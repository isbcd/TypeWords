import { ref } from 'vue'

/**
 * MOSS-TTS-Nano 本地语音桥接。
 *
 * 引擎与模型是站点 /moss/ 下的静态资源（Elffuss WebGPU 引擎 + onnxruntime-web 声码器 + bf16 打包权重），
 * 运行时动态加载，不进构建产物。加载失败或尚未就绪时，调用方（sound.ts）自动回退到原有的
 * 在线发音 API + 系统 TTS 链路，本模块永远不向上抛错。
 *
 * 权重说明：bf16.js 里的偏移表由离线转换生成，与 Elffuss 引擎运行时对官方 fp32 文件的
 * 「截断高 16 位 + 预转置」逐位一致；GPU 计算本就是 bf16，所以质量与 fp32 路径完全相同。
 */

export type MossStatus = 'idle' | 'loading' | 'ready' | 'error'

export const mossStatus = ref<MossStatus>('idle')
export const mossError = ref('')

const MOSS_BASE = '/moss/'
// wasmPaths 必须是绝对 URL：相对路径会在 onnxruntime-web 包内部按包自身位置解析，指向 /moss/libs/libs/ 而 404。
// 注意不能在模块顶层算 location.origin——本模块会被打进服务端预渲染的路径里，顶层访问 location 会让整站渲染崩。
function ortPath() {
  return new URL(MOSS_BASE + 'libs/', location.origin).href
}

let state: any = null
let loadPromise: Promise<void> | null = null

let generation = 0
let currentAudio: HTMLAudioElement | null = null

// 单词级缓存：背单词场景同一个词会反复播，命中即秒播。只缓存「单个词」，句子不缓存。
const wordCache = new Map<string, string>()
const WORD_CACHE_MAX = 300

export function mossIsReady() {
  return mossStatus.value === 'ready' && !!state
}

export function ensureMossLoaded(): Promise<void> {
  if (state) return Promise.resolve()
  if (!loadPromise) {
    mossStatus.value = 'loading'
    loadPromise = loadEngine().catch(e => {
      mossStatus.value = 'error'
      mossError.value = String((e as Error)?.message ?? e)
      loadPromise = null
      console.warn('[moss] 本地语音引擎加载失败，发音走原有链路：', e)
      throw e
    })
  }
  return loadPromise
}

/** 整文件下载（流式 + Cache API 二次访问免下载），与官方浏览器示例同逻辑 */
async function bytes(url: string, label: string): Promise<Uint8Array> {
  const cache = await caches.open('moss-tts-nano').catch(() => null)
  let r: Response | undefined = await cache?.match(url)
  if (!r) {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${label}: HTTP ${res.status}`)
    const parts: Uint8Array[] = []
    const reader = res.body!.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
    }
    r = new Response(new Blob(parts as BlobPart[]))
    try {
      await cache?.put(url, r.clone())
    } catch {
      /* 空间不足等：不缓存也能用 */
    }
  }
  return new Uint8Array(await r.arrayBuffer())
}

// ---- 以下文本切分 / 请求行 / WAV 封装与官方浏览器示例（MOSS-TTS-Nano-Reader, PR #104）同规则 ----

const END = /[.!?…。！？；;:："'」』）)\]]$/

/** 按句切段：太短的句子并到下一段，每段不超 75 个词片 */
function chunks(text: string, count: (s: string) => number, max = 75): string[] {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter(Boolean)
    .map(l => (END.test(l) ? l : l + (/[\u3040-\u30ff\u4e00-\u9fff]/.test(l) ? '。' : '.')))
  const sentences = lines.join(' ').split(/(?<=[.!?…。！？])\s*/).filter(s => s.trim())
  const out: string[] = []
  for (const s of sentences) {
    const last = out.at(-1)
    if (last && count(last) < 8 && count(last + ' ' + s) <= max) out[out.length - 1] = last + ' ' + s
    else out.push(s)
  }
  return out
}

/** 请求行（voice_clone 结构：用户前缀 + 音色码 + 文本 + 助手前缀，每行 17 列） */
function rows(manifest: any, codes: number[][], ids: number[]): Int32Array {
  const c = manifest.tts_config
  const t = manifest.prompt_templates
  const W = c.n_vq + 1
  const before = [...t.user_prompt_prefix_token_ids, c.audio_start_token_id]
  const after = [
    c.audio_end_token_id,
    ...t.user_prompt_after_reference_token_ids,
    ...ids,
    ...t.assistant_prompt_prefix_token_ids,
    c.audio_start_token_id,
  ]
  const n = before.length + codes.length + after.length
  const data = new Int32Array(n * W).fill(c.audio_pad_token_id)
  let r = 0
  for (const id of before) data[r++ * W] = id
  for (const frame of codes) {
    data[r * W] = c.audio_user_slot_token_id
    frame.forEach((code, q) => {
      data[r * W + 1 + q] = code
    })
    r++
  }
  for (const id of after) data[r++ * W] = id
  return data
}

/** 48kHz 立体声 16bit WAV */
function wav(left: Float32Array, right: Float32Array, rate: number): Blob {
  const n = left.length
  const b = new DataView(new ArrayBuffer(44 + n * 4))
  const s = (o: number, t: string) => [...t].forEach((ch, i) => b.setUint8(o + i, ch.charCodeAt(0)))
  s(0, 'RIFF')
  b.setUint32(4, 36 + n * 4, true)
  s(8, 'WAVEfmt ')
  b.setUint32(16, 16, true)
  b.setUint16(20, 1, true)
  b.setUint16(22, 2, true)
  b.setUint32(24, rate, true)
  b.setUint32(28, rate * 4, true)
  b.setUint16(32, 4, true)
  b.setUint16(34, 16, true)
  s(36, 'data')
  b.setUint32(40, n * 4, true)
  for (let i = 0; i < n; i++) {
    for (const [k, ch] of [left, right].entries()) {
      b.setInt16(44 + i * 4 + k * 2, Math.max(-1, Math.min(1, ch[i])) * 32767, true)
    }
  }
  return new Blob([b], { type: 'audio/wav' })
}

async function loadEngine() {
  const t0 = performance.now()
  const ORT_PATH = ortPath()
  const manifest = await (await fetch(MOSS_BASE + 'models/browser_poc_manifest.json')).json()
  const [{ cargaVoz }, { parseModel, createTokenizer, nmtNfkc }, ort] = await Promise.all([
    import(/* @vite-ignore */ MOSS_BASE + 'elffuss/js/provider.js'),
    import(/* @vite-ignore */ MOSS_BASE + 'libs/spm.js'),
    import(/* @vite-ignore */ ORT_PATH + 'ort.wasm.bundle.min.mjs'),
  ])
  ort.env.wasm.wasmPaths = ORT_PATH
  const bf16 = await import(/* @vite-ignore */ MOSS_BASE + 'bf16.js')
  const tok = createTokenizer(parseModel(await bytes(MOSS_BASE + 'models/tokenizer.model', 'tokenizer')), {
    normalize: nmtNfkc,
  })
  const voz = await cargaVoz()
  const inMemory = (u8: Uint8Array) => ({
    size: u8.length,
    slice: async (o: number, l: number) => u8.slice(o, o + l).buffer,
  })
  const files: Record<string, any> = {
    'moss_tts_global_bf16.data': inMemory(await bytes(MOSS_BASE + 'models/moss_tts_global_bf16.data', 'global transformer')),
    'moss_tts_local_bf16.data': inMemory(await bytes(MOSS_BASE + 'models/moss_tts_local_bf16.data', 'local transformer')),
  }
  const fuente = bf16.fuenteBF16(files, bf16.BF16_MAPA)
  let gen: (r: any, u: any) => Promise<any>
  let where: string
  const adapter = await (navigator as any).gpu?.requestAdapter?.()
  if (adapter) {
    const device = await adapter.requestDevice({
      requiredLimits: {
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxBufferSize: adapter.limits.maxBufferSize,
      },
    })
    const m = await voz.cargaMoss(fuente, device)
    gen = (r, u) => voz.generaTramasGPU(m, r, u, { max: manifest.generation_defaults.max_new_frames, lote: 8 })
    where = 'WebGPU'
  } else {
    const m = await (await voz.cargaVozCpu()).cargaMossCpu(fuente, { hilos: 1, maxFilas: 768, maxContexto: 1536 })
    gen = (r, u) => m.genera(r, u, { max: manifest.generation_defaults.max_new_frames })
    where = 'WebAssembly'
  }
  const codecData = await bytes(MOSS_BASE + 'models/moss_audio_tokenizer_decode_shared.data', 'audio codec')
  const codec = await ort.InferenceSession.create(
    await bytes(MOSS_BASE + 'models/moss_audio_tokenizer_decode_full.onnx', 'codec graph'),
    { executionProviders: ['wasm'], externalData: [{ path: 'moss_audio_tokenizer_decode_shared.data', data: codecData }] },
  )
  state = { manifest, tok, gen, codec, ort }
  mossStatus.value = 'ready'
  console.info(`[moss] 本地语音引擎就绪（${where}），加载用时 ${((performance.now() - t0) / 1000).toFixed(1)} 秒`)
}

/** 固定 AI 音色预设（相当于机器音色；value 对应 manifest builtin_voices 的 voice 名，'auto' = 按文本自动选） */
export const MOSS_VOICE_PRESETS = [
  { value: 'auto', label: '自动（中文→ Junhao，英文→ Ava）' },
  { value: 'Ava', label: 'Ava · 英文女声' },
  { value: 'Bella', label: 'Bella · 英文女声' },
  { value: 'Adam', label: 'Adam · 英文男声（新闻）' },
  { value: 'Nathan', label: 'Nathan · 英文男声' },
  { value: 'Trump', label: 'Trump · 英文男声' },
  { value: 'Junhao', label: 'Junhao · 中文男声' },
  { value: 'Xiaoyu', label: 'Xiaoyu · 中文女声' },
]

/** 中文走 Junhao、其余走 Ava（官方内置音色，均为预编码参考码） */
function autoVoice(text: string) {
  return /[\u4e00-\u9fff]/.test(text) ? 'Junhao' : 'Ava'
}

function isSingleWord(t: string) {
  const s = t.trim()
  return !!s && s.length <= 40 && !/[\s。！？，、.!?;,…]/.test(s)
}

async function generate(text: string, voiceName: string): Promise<Blob> {
  const { manifest, tok, gen, codec, ort } = state
  const voice = manifest.builtin_voices.find((v: any) => v.voice === voiceName) ?? manifest.builtin_voices[0]
  const parts = chunks(text, (s: string) => tok.encode(s).length)
  const rate = 48000
  const gap = new Float32Array(rate * 0.2)
  const L: Float32Array[] = []
  const R: Float32Array[] = []
  for (const piece of parts) {
    const got = await gen(rows(manifest, voice.prompt_audio_codes, tok.encode(piece)), Math.random)
    if (!got.length) continue
    const codes = new Int32Array(got.flat())
    const out = await codec.run({
      audio_codes: new ort.Tensor('int32', codes, [1, got.length, got[0].length]),
      audio_code_lengths: new ort.Tensor('int32', new Int32Array([got.length]), [1]),
    })
    const [, ch, n] = out.audio.dims
    const len = Math.min(n, Number(out.audio_lengths.data[0]))
    const d = out.audio.data as Float32Array
    L.push(d.slice(0, len), gap)
    R.push(d.slice(ch > 1 ? n : 0, (ch > 1 ? n : 0) + len), gap)
  }
  if (!L.length) throw new Error('MOSS 未生成音频')
  const cat = (a: Float32Array[]) => {
    const o = new Float32Array(a.reduce((s, x) => s + x.length, 0))
    let p = 0
    for (const x of a) {
      o.set(x, p)
      p += x.length
    }
    return o
  }
  return wav(cat(L), cat(R), rate)
}

export interface MossSpeakOptions {
  voice?: string
  rate?: number
  volume?: number
  onEnd?: () => void
  onError?: (e: any) => void
}

/** 朗读一段文本：生成 WAV 后用 <audio> 播放；新调用会打断上一次。失败只走 onError，不向上抛。 */
export async function mossSpeak(text: string, opts: MossSpeakOptions = {}) {
  const token = ++generation
  try {
    if (!state) await ensureMossLoaded()
    if (token !== generation) return
    const voiceName = opts.voice && opts.voice !== 'auto' ? opts.voice : autoVoice(text)
    // 缓存键含音色：切换音色预设后不能命中旧音色的缓存
    const key = isSingleWord(text) ? voiceName + ':' + text.trim().toLowerCase() : ''
    let url: string
    if (key && wordCache.has(key)) {
      url = wordCache.get(key)!
    } else {
      const blob = await generate(text, voiceName)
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
export function mossCancel() {
  generation++
  if (currentAudio) {
    currentAudio.pause()
    currentAudio.onended = null
    currentAudio.onerror = null
    currentAudio = null
  }
}