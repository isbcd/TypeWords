import { ref } from 'vue'

/**
 * Kokoro-82M 本地语音桥接（kokoro-js 浏览器版，离线合成）。
 *
 * 引擎、模型、音色是站点 /kokoro/ 下的静态资源（reports/make-kokoro-offline.py 生成、assemble-web.py 复制），
 * 运行时动态加载，不进构建产物。加载失败或尚未就绪时，调用方（sound.ts）自动回退到原有的在线发音 API +
 * 系统 TTS 链路，本模块永远不向上抛错。
 *
 * 离线：模型只从 /kokoro/models/ 读（transformersEnv.allowRemoteModels=false），不经浏览器缓存——本地服务器
 * 直接读，免得在 WebKit 存储里再存一份 310MB；ONNX Runtime 运行文件从 /kokoro/ort/ 读；音色从 /kokoro/voices/
 * 读（kokoro.web.js 的音色地址已由打包脚本改成本地）。有 WebGPU 用 WebGPU，没有用 WebAssembly（CPU），都是全精度模型。
 *
 * 音色只有两个：Bella（美音女）、Fable（英音男）——用户两轮单词核对后定（dev_log 493514、493515）。
 */

export type KokoroStatus = 'idle' | 'loading' | 'ready' | 'error'

export const kokoroStatus = ref<KokoroStatus>('idle')
export const kokoroError = ref('')

export const KOKORO_VOICES = [
  { value: 'af_bella', label: 'Bella · 美音女' },
  { value: 'bm_fable', label: 'Fable · 英音男' },
]

const BASE = '/kokoro/'
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX'
// 每段之间的停顿（长文本按句切开分别合成后拼接）
const GAP_SEC = 0.2
// 首尾静音裁剪：Kokoro 每段前留约 0.2–0.4 秒、后留约 0.1–0.5 秒的静音。以峰值的 0.5% 判出声
// （实测 h、θ 等弱起音也在 RMS 起点 10 毫秒内），前留 40 毫秒、后留 100 毫秒，不切掉弱辅音。
const TRIM_THRESHOLD = 0.005
const TRIM_LEAD_SEC = 0.04
const TRIM_TAIL_SEC = 0.1

let state: { tts: any } | null = null
let loadPromise: Promise<void> | null = null
let queue: Promise<unknown> = Promise.resolve()

let generation = 0
let currentAudio: HTMLAudioElement | null = null

// 单词级缓存：背单词场景同一个词会反复播，命中即秒播。只缓存「单个词」，句子不缓存。
const wordCache = new Map<string, string>()
const WORD_CACHE_MAX = 300

export function kokoroIsReady() {
  return kokoroStatus.value === 'ready' && !!state
}

export function ensureKokoroLoaded(): Promise<void> {
  if (state) return Promise.resolve()
  if (!loadPromise) {
    kokoroStatus.value = 'loading'
    loadPromise = loadEngine().catch(e => {
      kokoroStatus.value = 'error'
      kokoroError.value = String((e as Error)?.message ?? e)
      loadPromise = null
      console.warn('[kokoro] 本地语音引擎加载失败，发音走原有链路：', e)
      throw e
    })
  }
  return loadPromise
}

async function loadEngine() {
  const t0 = performance.now()
  const k = await import(/* @vite-ignore */ BASE + 'kokoro.web.js')
  // wasmPaths 必须是绝对 URL：相对路径会在 onnxruntime-web 内部按它自己的位置解析。
  // 不能在模块顶层算 location.origin——本模块会被打进服务端预渲染的路径里。
  k.env.wasmPaths = new URL(BASE + 'ort/', location.origin).href
  const te = k.transformersEnv
  te.allowRemoteModels = false
  te.allowLocalModels = true
  te.localModelPath = BASE + 'models/'
  te.useBrowserCache = false
  const adapter = await (navigator as any).gpu?.requestAdapter?.()
  const device = adapter ? 'webgpu' : 'wasm'
  const tts = await k.KokoroTTS.from_pretrained(MODEL_ID, { dtype: 'fp32', device })
  // 预热：第一次合成要编译显卡程序，实测比之后慢约 1.8 秒（首词 2.2 秒、之后约 0.4 秒）。在就绪前静音合成一次，
  // 这段时间发音仍走原有链路；就绪后用户点的第一个词就不再等这一下。与音色无关，用列表第一个即可。
  const t1 = performance.now()
  await tts.generate('Hello.', { voice: KOKORO_VOICES[0].value })
  const warmSec = (performance.now() - t1) / 1000
  state = { tts }
  kokoroStatus.value = 'ready'
  console.info(
    `[kokoro] 本地语音引擎就绪（${adapter ? 'WebGPU' : 'WebAssembly'}），加载用时 ${((performance.now() - t0) / 1000).toFixed(1)} 秒（含预热 ${warmSec.toFixed(1)} 秒）`,
  )
}

function checkVoice(voice: string) {
  if (!KOKORO_VOICES.some(v => v.value === voice)) throw new Error(`未知的 AI 音色：${voice}`)
}

function isSingleWord(t: string) {
  const s = t.trim()
  return !!s && s.length <= 40 && !/[\s。！？，、.!?;,…]/.test(s)
}

const END = /[.!?…;:"')\]]$/

/** 按句切段：没有句末标点的补句号；每句单独合成，避免长文本超出模型一次能读的长度被截断。 */
function chunks(text: string): string[] {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.replace(/[ \t　]+/g, ' ').trim())
    .filter(Boolean)
    .map(l => (END.test(l) ? l : l + '.'))
  return lines
    .join(' ')
    .split(/(?<=[.!?…])\s+/)
    .filter(s => s.trim())
}

function trimSilence(x: Float32Array, rate: number): Float32Array {
  let peak = 0
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]))
  if (peak === 0) return x
  const thr = peak * TRIM_THRESHOLD
  let a = 0
  while (a < x.length && Math.abs(x[a]) < thr) a++
  let b = x.length - 1
  while (b > a && Math.abs(x[b]) < thr) b--
  return x.subarray(Math.max(0, a - Math.round(rate * TRIM_LEAD_SEC)), Math.min(x.length, b + 1 + Math.round(rate * TRIM_TAIL_SEC)))
}

function wav(x: Float32Array, rate: number): Blob {
  const n = x.length
  const b = new DataView(new ArrayBuffer(44 + n * 2))
  const s = (o: number, t: string) => {
    for (let i = 0; i < t.length; i++) b.setUint8(o + i, t.charCodeAt(i))
  }
  s(0, 'RIFF')
  b.setUint32(4, 36 + n * 2, true)
  s(8, 'WAVE')
  s(12, 'fmt ')
  b.setUint32(16, 16, true)
  b.setUint16(20, 1, true)
  b.setUint16(22, 1, true)
  b.setUint32(24, rate, true)
  b.setUint32(28, rate * 2, true)
  b.setUint16(32, 2, true)
  b.setUint16(34, 16, true)
  s(36, 'data')
  b.setUint32(40, n * 2, true)
  for (let i = 0; i < n; i++) b.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 32767, true)
  return new Blob([b], { type: 'audio/wav' })
}

/** 合成一段文本为 WAV；同一时间只跑一个合成（排队），新请求不会和上一个抢显卡。 */
function synthesize(text: string, voice: string): Promise<Blob> {
  const run = queue.then(async () => {
    const parts: Float32Array[] = []
    let rate = 0
    for (const piece of chunks(text)) {
      const a = await state!.tts.generate(piece, { voice })
      rate = a.sampling_rate
      parts.push(trimSilence(a.audio, rate))
    }
    if (!parts.length) throw new Error('Kokoro 未生成音频')
    const gap = Math.round(rate * GAP_SEC)
    const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0) + gap * (parts.length - 1))
    let p = 0
    parts.forEach((part, i) => {
      out.set(part, p)
      p += part.length + (i < parts.length - 1 ? gap : 0)
    })
    return wav(out, rate)
  })
  queue = run.catch(() => {})
  return run
}

export interface KokoroSpeakOptions {
  voice: string
  rate?: number
  volume?: number
  onEnd?: () => void
  onError?: (e: any) => void
}

/** 朗读一段文本：生成 WAV 后用 <audio> 播放；新调用会打断上一次。失败只走 onError，不向上抛。 */
export async function kokoroSpeak(text: string, opts: KokoroSpeakOptions) {
  const token = ++generation
  try {
    checkVoice(opts.voice)
    if (!state) await ensureKokoroLoaded()
    if (token !== generation) return
    // 缓存键含音色：切换音色后不能命中旧音色的缓存
    const key = isSingleWord(text) ? opts.voice + ':' + text.trim().toLowerCase() : ''
    let url: string
    if (key && wordCache.has(key)) {
      url = wordCache.get(key)!
    } else {
      const blob = await synthesize(text, opts.voice)
      if (token !== generation) return
      url = URL.createObjectURL(blob)
      if (key) {
        wordCache.set(key, url)
        if (wordCache.size > WORD_CACHE_MAX) {
          // 淘汰最久未用的（Map 保持插入顺序）；不 revoke 旧 URL，可能还有元素在播
          const oldest = wordCache.keys().next().value
          if (oldest !== undefined) wordCache.delete(oldest)
        }
      }
    }
    if (token !== generation) return
    currentAudio?.pause()
    const audio = new Audio(url)
    audio.playbackRate = opts.rate ?? 1
    audio.volume = opts.volume ?? 1
    currentAudio = audio
    audio.onended = () => {
      if (token !== generation) return
      currentAudio = null
      opts.onEnd?.()
    }
    audio.onerror = () => {
      if (token !== generation) return
      currentAudio = null
      opts.onError?.(new Error('音频播放失败'))
    }
    await audio.play()
  } catch (e) {
    if (token === generation) opts.onError?.(e)
  }
}

/** 打断当前朗读（切词、退出练习时调用） */
export function kokoroCancel() {
  generation++
  if (currentAudio) {
    currentAudio.pause()
    currentAudio.onended = null
    currentAudio.onerror = null
    currentAudio = null
  }
}
