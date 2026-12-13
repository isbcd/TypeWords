// 后台预加载本地语音引擎（Kokoro）：启动即开始加载模型、初始化 WebGPU，
// 首次点发音就不用等加载；引擎未就绪期间发音自动走原有在线/系统链路，无感知。
// 设置里明确选了「系统语音」时不预加载（省内存），之后在设置页切回本地语音会补触发加载。
import { useSettingStore } from '@/core/stores/setting'

export default defineNuxtPlugin(() => {
  try {
    const settingStore = useSettingStore()
    if (settingStore.voiceEngine === 'system') return
  } catch {
    /* 存储尚未就绪时按默认（本地语音）预加载 */
  }
  import('@/core/kokoro').then(m => {
    m.ensureKokoroLoaded().catch(() => {})
  })
})
