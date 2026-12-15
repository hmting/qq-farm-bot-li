<script setup lang="ts">
import { NCard } from 'naive-ui/es/card'
import { NModal } from 'naive-ui/es/modal'
import { NRadio, NRadioGroup } from 'naive-ui/es/radio'
import { NTab, NTabs } from 'naive-ui/es/tabs'
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import api, { getApiErrorMessage } from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSelect from '@/components/ui/BaseSelect.vue'
import BaseTextarea from '@/components/ui/BaseTextarea.vue'
import { runWxLoginStatusPoll } from '@/utils/wx-login-poll'

const props = defineProps<{
  show: boolean
  editData?: any
}>()

const emit = defineEmits(['close', 'saved'])

const loading = ref(false)
const errorMessage = ref('')
const activeLoginTab = ref<'code' | 'wx_qr' | 'qq_qr' | 'capture'>('code')
const loginSettingsLoaded = ref(false)
const loginSettings = ref({
  wechatQrLogin: true,
  qqQrLogin: false,
  napCatEndpoint: '',
  napCatSignature: '',
})
let loginSettingsRequestVersion = 0
const wxTaskId = ref('')
const wxStatus = ref('')
const wxError = ref('')
const wxLoading = ref(false)
const wxQrUrl = ref('')

interface WxScanChannel {
  id: string
  label: string
  description: string
  can_refresh: boolean
  available: boolean
}

// 渠道列表与顺序全部由后端注册表下发；这里只保留一份兜底，避免旧服务端接口缺失时无法扫码。
const wxChannels = ref<WxScanChannel[]>([])
const wxChannel = ref('gameassist')
const wxActiveChannelCanRefresh = ref(true)
const wxChannelOptions = computed(() => wxChannels.value.map(item => ({
  label: item.available ? item.label : `${item.label}(已失效)`,
  value: item.id,
  disabled: !item.available,
})))
const wxChannelDescription = computed(() => {
  const active = wxChannels.value.find(item => item.id === wxChannel.value)
  if (!active)
    return ''
  return active.available ? active.description : `${active.description} · 该渠道已停用`
})

async function loadWxChannels() {
  try {
    const { data } = await api.get('/api/wx-login/channels', { timeout: 15000, skipErrorToast: true } as any)
    const list = data?.data?.channels
    if (!data?.ok || !Array.isArray(list))
      return
    wxChannels.value = list as WxScanChannel[]
    // 编辑态优先沿用账号原来的可用渠道，其次用服务端默认（PC 应用宝）。
    const preferred = String(props.editData?.wxLoginProvider || '')
    const usable = (id: string) => list.some((item: any) => item.id === id && item.available)
    if (preferred && usable(preferred))
      wxChannel.value = preferred
    else if (!usable(wxChannel.value))
      wxChannel.value = String(data.data.default_channel || list.find((item: any) => item.available)?.id || 'appstore')
  }
  catch {
    if (!wxChannels.value.length) {
      wxChannels.value = [
        { id: 'appstore', label: '应用宝', description: '微信扫码 · 需小游戏权限', can_refresh: true, available: true },
        { id: 'gameassist', label: '腾讯手游助手', description: '微信扫码 · 支持自动连回', can_refresh: true, available: true },
        { id: 'ldplayer', label: '雷电模拟器', description: '微信扫码 · 一次性票据，掉线需重扫', can_refresh: false, available: true },
      ]
    }
  }
}

// 渠道一换，旧二维码就属于上一个渠道，必须重新取码。
function onWxChannelChange() {
  if (props.show && activeLoginTab.value === 'wx_qr')
    void startWxLogin()
}
let wxPollTimer: ReturnType<typeof setTimeout> | undefined
let wxQrObjectUrl = ''
let wxFlowVersion = 0
let wxPollController: AbortController | undefined
let wxPollInFlight: Promise<void> | undefined
let wxPollKey = ''
let wxPendingCode = ''
// 编辑态扫码时，后端 /api/wx-login/tasks/:id/code 已经把 Code 和凭据写回账号；
// 后续保存账号接口必须知道这一点，否则会把同一个 Code 误判成「已经用过」。
let wxPendingCodeSaved = false
// 扫码确认后后端会返回续期凭据（refreshtoken 等），随账号一起保存才能免扫码续期。
let wxPendingCredential: Record<string, any> | null = null
const qqTaskId = ref('')
const qqStatus = ref('')
const qqError = ref('')
const qqLoading = ref(false)
const qqQrUrl = ref('')
let qqPollTimer: ReturnType<typeof setTimeout> | undefined
let qqFlowVersion = 0
let qqPollController: AbortController | undefined
let qqPollInFlight: Promise<void> | undefined
let qqPollKey = ''
let qqPendingCode = ''
let qrNameSubmitTimer: ReturnType<typeof setTimeout> | undefined

// 抓包登录（MITM 代理抓 Code）
interface CaptureFlowState {
  id: string
  platform: 'qq' | 'wx'
  codeCaptured: boolean
  accountGid: string
  friendCount: number
  captureStatus: string
  proxy: {
    running: boolean
    status: string
    error: string
  }
  publicInfo: {
    host: string
    addresses: { address: string, kind: string }[]
    mitmPort: number
    remainingSec: number
    certificateUrl: string
  }
}
const captureEnabled = ref(true)
const captureLoading = ref(false)
const captureChecking = ref(false)
const captureCompleting = ref(false)
const captureError = ref('')
const captureCopiedField = ref<'host' | 'port' | ''>('')
const captureAccountName = ref('')
const capturePlatform = ref<'qq' | 'wx'>('qq')
const captureFlow = ref<CaptureFlowState | null>(null)
let capturePollTimer: ReturnType<typeof setTimeout> | undefined
let captureFlowVersion = 0
let capturePollInFlight: Promise<void> | undefined

const captureCurrentStep = computed(() => {
  if (!captureFlow.value)
    return '开始新的抓取任务'
  if (!captureFlow.value.codeCaptured)
    return `设置 Wi-Fi 代理并打开${captureFlow.value.platform === 'qq' ? ' QQ' : '微信'}农场`
  return '已抓到 Code，点击完成添加'
})

const captureNextStep = computed(() => {
  if (!captureFlow.value)
    return '开始后按本次显示的代理信息设置手机 Wi-Fi'
  if (!captureFlow.value.codeCaptured)
    return '重新打开小程序，并保持农场页面打开'
  if (captureFlow.value.platform === 'qq')
    return `点击完成${props.editData ? '更新' : '添加'}账号，好友 GID 将在后台同步`
  return `点击完成${props.editData ? '更新' : '添加'}账号`
})

const wechatQrLoginEnabled = computed(() => loginSettingsLoaded.value && loginSettings.value.wechatQrLogin)
const qqQrLoginEnabled = computed(() => loginSettingsLoaded.value && loginSettings.value.qqQrLogin)

// 表单数据
const form = reactive({
  name: '',
  code: '',
  platform: 'qq' as 'qq' | 'wx',
})

// 添加账号
async function addAccount(data: any, isRelogin = false) {
  const name = String(data?.name || '').trim()
  if (!isRelogin && !name) {
    errorMessage.value = '请输入账号备注'
    return false
  }

  loading.value = true
  errorMessage.value = ''
  try {
    const res = await api.post('/api/accounts', { ...data, name })
    if (res.data.ok) {
      emit('saved')
      close()
      return true
    }
    else {
      errorMessage.value = `保存失败: ${getApiErrorMessage(res.data, '请求失败')}`
    }
  }
  catch (e: any) {
    errorMessage.value = `保存失败: ${getApiErrorMessage(e, '请求失败')}`
  }
  finally {
    loading.value = false
  }

  return false
}

function clearQrNameSubmitTimer() {
  if (qrNameSubmitTimer) {
    clearTimeout(qrNameSubmitTimer)
    qrNameSubmitTimer = undefined
  }
}

async function addQrAccount(platform: 'wx' | 'qq', code: string, nickname: string, credential: Record<string, any> | null = null, codeSaved = false) {
  const name = form.name.trim() || nickname
  if (platform === 'wx') {
    wxPendingCode = code
    wxPendingCodeSaved = codeSaved
    // 部分环境不回传 refreshtoken，但 loginBuffer 仍是长效凭证，
    // 不能因为缺刷新令牌就把整套续期凭据丢掉。
    if (credential && (credential.refreshtoken || credential.loginBuffer || credential.expires_at))
      wxPendingCredential = credential
  }
  else {
    qqPendingCode = code
  }

  if (!name) {
    if (platform === 'wx') {
      wxStatus.value = '登录授权已完成，等待填写账号备注'
      wxError.value = '未获取到微信昵称，请填写账号备注'
    }
    else {
      qqStatus.value = '登录授权已完成，等待填写账号备注'
      qqError.value = '未获取到 QQ 昵称，请填写账号备注'
    }
    return
  }

  form.name = name
  await submitPendingQrAccount(platform)
}

async function submitPendingQrAccount(platform: 'wx' | 'qq') {
  const name = form.name.trim() || props.editData?.name || ''
  const code = platform === 'wx' ? wxPendingCode : qqPendingCode
  const codeSaved = platform === 'wx' && wxPendingCodeSaved
  if (!name || !code || !props.show || activeLoginTab.value !== `${platform}_qr`)
    return

  if (platform === 'wx') {
    wxPendingCode = ''
    wxPendingCodeSaved = false
    wxError.value = ''
    wxStatus.value = props.editData ? '正在重新登录...' : '正在添加账号...'
  }
  else {
    qqPendingCode = ''
    qqError.value = ''
    qqStatus.value = props.editData ? '正在重新登录...' : '正在添加账号...'
  }

  const credential = platform === 'wx' ? wxPendingCredential : null
  const payload: any = {
    // 编辑态重扫时直接更新原账号，不再靠备注名碰巧匹配（不匹配会新增重复账号）。
    ...(props.editData?.id ? { id: String(props.editData.id) } : {}),
    name,
    code,
    platform,
    loginType: 'manual',
    // 重新登录即代表上一次的续期失败已恢复：显式清空失败标记，
    // 否则账号管理页会一直显示「待续期」的琥珀色。
    wxCredentialRefreshError: '',
    wxCredentialLastAttemptAt: Date.now(),
    ...(codeSaved ? { wxQrCodeSaved: true } : {}),
    ...(credential
      ? {
          wxid: credential.wxid,
          refreshtoken: credential.refreshtoken,
          accesstoken: credential.accesstoken,
          loginBuffer: credential.loginBuffer,
          wxLoginProvider: credential.wxLoginProvider,
          expires_in: credential.expires_in,
          expires_at: credential.expires_at,
          wxCredentialRefreshedAt: Number(credential.wxCredentialRefreshedAt) || Date.now(),
        }
      : {}),
  }
  const saved = await addAccount(payload, !!props.editData)
  if (saved) {
    wxPendingCredential = null
    wxPendingCodeSaved = false
  }
  else if (props.show && activeLoginTab.value === `${platform}_qr`) {
    if (platform === 'wx') {
      wxPendingCode = code
      wxPendingCodeSaved = codeSaved
    }
    else {
      qqPendingCode = code
    }
  }
}

async function loadLoginSettings() {
  const requestVersion = ++loginSettingsRequestVersion
  loginSettingsLoaded.value = false
  try {
    const response = await api.get('/api/settings/login-config', { skipErrorToast: true } as any)
    if (requestVersion !== loginSettingsRequestVersion)
      return
    const data = response.data?.data
    loginSettings.value = {
      wechatQrLogin: typeof data?.wechatQrLogin === 'boolean' ? data.wechatQrLogin : true,
      qqQrLogin: typeof data?.qqQrLogin === 'boolean' ? data.qqQrLogin : false,
      napCatEndpoint: typeof data?.napCatEndpoint === 'string' ? data.napCatEndpoint : '',
      napCatSignature: typeof data?.napCatSignature === 'string' ? data.napCatSignature : '',
    }
  }
  catch {
    if (requestVersion !== loginSettingsRequestVersion)
      return
    // Keep the existing login entries available when an older server has no endpoint yet.
    loginSettings.value = {
      wechatQrLogin: true,
      qqQrLogin: false,
      napCatEndpoint: '',
      napCatSignature: '',
    }
  }
  finally {
    if (requestVersion === loginSettingsRequestVersion) {
      loginSettingsLoaded.value = true
      if (activeLoginTab.value === 'wx_qr' && !loginSettings.value.wechatQrLogin)
        activeLoginTab.value = 'code'
      if (activeLoginTab.value === 'qq_qr' && !loginSettings.value.qqQrLogin)
        activeLoginTab.value = 'code'
      if (activeLoginTab.value === 'qq_qr' && loginSettings.value.qqQrLogin && !qqTaskId.value)
        void startQqLogin()
    }
  }
}

// 手动提交
async function submitManual() {
  errorMessage.value = ''
  if (!props.editData && !form.name.trim()) {
    errorMessage.value = '请输入账号备注'
    return
  }
  if (!form.code) {
    errorMessage.value = '请输入Code'
    return
  }
  form.name = form.name.trim()

  let code = form.code.trim()
  const match = code.match(/[?&]code=([^&]+)/i)
  if (match && match[1]) {
    code = decodeURIComponent(match[1])
    form.code = code
  }

  const payload: any = {
    name: form.name,
    code,
    platform: props.editData ? (props.editData.platform || 'qq') : form.platform,
    loginType: 'manual',
  }

  await addAccount(payload, !!props.editData)
}

function stopWxPolling() {
  if (wxPollTimer) {
    clearTimeout(wxPollTimer)
    wxPollTimer = undefined
  }
  wxPollController?.abort()
  wxPollController = undefined
}

function resetWxLogin() {
  const oldTaskId = wxTaskId.value
  wxFlowVersion += 1
  stopWxPolling()
  if (oldTaskId) {
    void api.delete(`/api/wx-login/tasks/${oldTaskId}`, { skipErrorToast: true } as any).catch(() => undefined)
  }
  if (wxQrObjectUrl) {
    URL.revokeObjectURL(wxQrObjectUrl)
    wxQrObjectUrl = ''
  }
  wxTaskId.value = ''
  wxStatus.value = ''
  wxError.value = ''
  wxQrUrl.value = ''
  wxLoading.value = false
  wxPendingCredential = null
  wxPendingCode = ''
  wxPendingCodeSaved = false
  clearQrNameSubmitTimer()
}

function isWxFlowActive(taskId: string, flowVersion: number) {
  return flowVersion === wxFlowVersion && taskId === wxTaskId.value
}

async function getWxCodeAndAdd(taskId: string, flowVersion: number) {
  if (!isWxFlowActive(taskId, flowVersion))
    return
  // 编辑态重扫把账号 id 一并交给后端，让新凭据直接写回原账号；
  // 即便前端后续保存失败，也不会留下旧 token / 旧错误标记。
  const editAccountId = props.editData?.id ? String(props.editData.id) : ''
  const codeResult = await api.post(`/api/wx-login/tasks/${taskId}/code`, editAccountId ? { account_id: editAccountId } : undefined)
  if (!isWxFlowActive(taskId, flowVersion))
    return
  const code = String(codeResult.data?.data?.code || '').trim()
  const nickname = String(codeResult.data?.data?.nickname || '').trim()
  const credential = codeResult.data?.data?.credential || null
  const codeSaved = codeResult.data?.data?.code_saved === true
  if (!code)
    throw new Error('未获取到登录 Code')

  await addQrAccount('wx', code, nickname, credential, codeSaved)
}

async function confirmWxLogin(taskId: string, flowVersion: number) {
  if (!isWxFlowActive(taskId, flowVersion))
    return
  wxStatus.value = '正在建立登录会话...'
  await api.post(`/api/wx-login/tasks/${taskId}/confirm`)
  if (!isWxFlowActive(taskId, flowVersion))
    return
  await getWxCodeAndAdd(taskId, flowVersion)
}

async function pollWxLoginRequest(taskId: string, flowVersion: number) {
  if (!isWxFlowActive(taskId, flowVersion))
    return

  const controller = new AbortController()
  wxPollController = controller
  try {
    const response = await runWxLoginStatusPoll(() => api.get(`/api/wx-login/tasks/${taskId}/status`, {
      timeout: 40000,
      signal: controller.signal,
      skipErrorToast: true,
    } as any))
    if (!isWxFlowActive(taskId, flowVersion))
      return
    const status = response.data?.data?.status
    if (status === 'waiting') {
      wxStatus.value = '等待微信扫码'
    }
    else if (status === 'scanned') {
      wxStatus.value = '已扫码，请在手机上确认'
    }
    else if (status === 'authorized') {
      stopWxPolling()
      await confirmWxLogin(taskId, flowVersion)
      return
    }
    else if (['cancelled', 'expired', 'failed'].includes(status)) {
      wxError.value = '二维码已失效，请重新获取'
      return
    }
    wxPollTimer = setTimeout(() => void pollWxLogin(taskId, flowVersion), 1200)
  }
  catch (error: any) {
    if (!isWxFlowActive(taskId, flowVersion) || error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED')
      return
    wxError.value = getApiErrorMessage(error, '登录状态检查失败')
  }
  finally {
    if (wxPollController === controller)
      wxPollController = undefined
  }
}

async function pollWxLogin(taskId: string, flowVersion: number) {
  if (!isWxFlowActive(taskId, flowVersion))
    return

  const previous = wxPollInFlight
  const previousKey = wxPollKey
  if (previous) {
    await previous.catch(() => undefined)
    if (!isWxFlowActive(taskId, flowVersion))
      return
    if (previousKey === `${taskId}:${flowVersion}`)
      return
  }

  const current = pollWxLoginRequest(taskId, flowVersion)
  wxPollInFlight = current
  wxPollKey = `${taskId}:${flowVersion}`
  try {
    await current
  }
  finally {
    if (wxPollInFlight === current) {
      wxPollInFlight = undefined
      wxPollKey = ''
    }
  }
}

async function startWxLogin() {
  if (!wechatQrLoginEnabled.value) {
    activeLoginTab.value = 'code'
    return
  }
  resetWxLogin()
  const flowVersion = wxFlowVersion
  wxLoading.value = true
  try {
    const response = await api.post('/api/wx-login/tasks', { app_id: 'wx5306c5978fdb76e4', channel: wxChannel.value })
    const task = response.data?.data
    const taskId = String(task?.task_id || '')
    if (!taskId)
      throw new Error('未创建登录任务')
    wxActiveChannelCanRefresh.value = task?.can_refresh !== false
    if (flowVersion !== wxFlowVersion) {
      void api.delete(`/api/wx-login/tasks/${taskId}`, { skipErrorToast: true } as any).catch(() => undefined)
      return
    }
    wxTaskId.value = taskId
    const qrResponse = await api.get(task.qr_url, { responseType: 'blob' })
    if (!isWxFlowActive(taskId, flowVersion))
      return
    wxQrObjectUrl = URL.createObjectURL(qrResponse.data)
    wxQrUrl.value = wxQrObjectUrl
    wxStatus.value = '等待微信扫码'
    void pollWxLogin(taskId, flowVersion)
  }
  catch (error: any) {
    if (flowVersion !== wxFlowVersion)
      return
    wxError.value = getApiErrorMessage(error, '二维码获取失败')
  }
  finally {
    if (flowVersion === wxFlowVersion)
      wxLoading.value = false
  }
}

function stopQqPolling() {
  if (qqPollTimer) {
    clearTimeout(qqPollTimer)
    qqPollTimer = undefined
  }
  qqPollController?.abort()
  qqPollController = undefined
}

function resetQqLogin() {
  const taskId = qqTaskId.value
  qqFlowVersion += 1
  stopQqPolling()
  if (taskId)
    void cancelQqLoginTask(taskId)
  qqTaskId.value = ''
  qqStatus.value = ''
  qqError.value = ''
  qqQrUrl.value = ''
  qqLoading.value = false
  qqPendingCode = ''
  clearQrNameSubmitTimer()
}

function isQqFlowActive(taskId: string, flowVersion: number) {
  return flowVersion === qqFlowVersion && taskId === qqTaskId.value
}

function ensureQqApiOk(response: any, fallback: string) {
  const payload = response?.data
  if (payload?.ok === false)
    throw new Error(getApiErrorMessage(payload, fallback))
  return payload
}

async function getQqCodeAndAdd(taskId: string, flowVersion: number) {
  if (!isQqFlowActive(taskId, flowVersion))
    return
  qqLoading.value = true
  qqStatus.value = '正在获取小程序授权 Code...'
  try {
    const response = await api.post(`/api/qq-login/tasks/${taskId}/code`, undefined, { timeout: 120000 } as any)
    if (!isQqFlowActive(taskId, flowVersion))
      return
    const payload = ensureQqApiOk(response, '获取小程序授权 Code 失败')
    const code = String(payload?.data?.code || '').trim()
    const nickname = String(payload?.data?.nickname || '').trim()
    if (!code)
      throw new Error('未获取到登录 Code')
    await addQrAccount('qq', code, nickname)
  }
  catch (error: any) {
    if (isQqFlowActive(taskId, flowVersion))
      qqError.value = getApiErrorMessage(error, '获取小程序授权 Code 失败')
  }
  finally {
    if (isQqFlowActive(taskId, flowVersion))
      qqLoading.value = false
  }
}

async function cancelQqLoginTask(taskId: string) {
  if (!taskId)
    return
  try {
    const response = await api.post(`/api/qq-login/tasks/${taskId}/cancel`, undefined, {
      timeout: 120000,
      skipErrorToast: true,
    } as any)
    ensureQqApiOk(response, 'QQ 登录任务取消失败')
  }
  catch {}
}

async function pollQqLoginRequest(taskId: string, flowVersion: number) {
  if (!isQqFlowActive(taskId, flowVersion))
    return

  const controller = new AbortController()
  qqPollController = controller
  try {
    const response = await api.post(`/api/qq-login/tasks/${taskId}/status`, undefined, {
      timeout: 120000,
      signal: controller.signal,
      skipErrorToast: true,
    } as any)
    if (!isQqFlowActive(taskId, flowVersion))
      return

    const payload = ensureQqApiOk(response, 'QQ 登录状态检查失败')
    const task = payload?.data
    if (!task)
      throw new Error('QQ 登录状态返回无效')
    const status = String(task?.status || '').trim()
    const qrImage = String(task?.qr_image || '').trim()
    if (qrImage)
      qqQrUrl.value = qrImage

    if (status === 'waiting_scan') {
      qqStatus.value = '等待 QQ 扫码'
    }
    else if (status === 'scanned') {
      qqStatus.value = '已扫码，请在手机上确认'
    }
    else if (status === 'confirmed') {
      stopQqPolling()
      await getQqCodeAndAdd(taskId, flowVersion)
      return
    }
    else if (['cancelled', 'expired', 'failed'].includes(status)) {
      qqError.value = '二维码已失效，请重新获取'
      return
    }
    if (!status) {
      qqError.value = 'QQ 登录状态异常，请重新获取二维码'
      return
    }
    qqPollTimer = setTimeout(() => void pollQqLogin(taskId, flowVersion), 1200)
  }
  catch (error: any) {
    if (!isQqFlowActive(taskId, flowVersion) || error?.name === 'CanceledError' || error?.code === 'ERR_CANCELED')
      return
    qqError.value = getApiErrorMessage(error, 'QQ 登录状态检查失败')
  }
  finally {
    if (qqPollController === controller)
      qqPollController = undefined
  }
}

async function pollQqLogin(taskId: string, flowVersion: number) {
  if (!isQqFlowActive(taskId, flowVersion))
    return

  const previous = qqPollInFlight
  const previousKey = qqPollKey
  if (previous) {
    await previous.catch(() => undefined)
    if (!isQqFlowActive(taskId, flowVersion))
      return
    if (previousKey === `${taskId}:${flowVersion}`)
      return
  }

  const current = pollQqLoginRequest(taskId, flowVersion)
  qqPollInFlight = current
  qqPollKey = `${taskId}:${flowVersion}`
  try {
    await current
  }
  finally {
    if (qqPollInFlight === current) {
      qqPollInFlight = undefined
      qqPollKey = ''
    }
  }
}

async function startQqLogin() {
  if (!qqQrLoginEnabled.value) {
    activeLoginTab.value = 'code'
    return
  }
  resetQqLogin()
  const flowVersion = qqFlowVersion
  qqLoading.value = true
  try {
    const response = await api.post('/api/qq-login/tasks')
    const payload = ensureQqApiOk(response, 'QQ 登录二维码获取失败')
    const task = payload?.data
    const taskId = String(task?.task_id || '')
    const qrImage = String(task?.qr_image || '')
    if (!taskId || !qrImage)
      throw new Error('未创建 QQ 登录任务')
    if (flowVersion !== qqFlowVersion)
      return
    qqTaskId.value = taskId
    qqQrUrl.value = qrImage
    qqStatus.value = '等待 QQ 扫码'
    void pollQqLogin(taskId, flowVersion)
  }
  catch (error: any) {
    if (flowVersion === qqFlowVersion)
      qqError.value = getApiErrorMessage(error, 'QQ 登录二维码获取失败')
  }
  finally {
    if (flowVersion === qqFlowVersion)
      qqLoading.value = false
  }
}

function stopCapturePolling() {
  if (capturePollTimer) {
    clearTimeout(capturePollTimer)
    capturePollTimer = undefined
  }
}

function isCaptureFlowActive(flowVersion: number) {
  return flowVersion === captureFlowVersion && !!captureFlow.value && props.show && activeLoginTab.value === 'capture'
}

async function pollCaptureSession(flowVersion: number) {
  if (!isCaptureFlowActive(flowVersion) || captureChecking.value || captureCompleting.value)
    return
  const flowId = captureFlow.value?.id
  if (!flowId)
    return
  captureChecking.value = true
  const current = (async () => {
    try {
      const { data } = await api.get(`/api/capture/sessions/${flowId}`, { timeout: 20000 })
      if (!isCaptureFlowActive(flowVersion) || !data?.data)
        return
      captureFlow.value = data.data
      captureError.value = data.data.proxy?.error || ''
      // 抓到 Code 后停轮询，等用户点“完成添加”
      if (data.data.codeCaptured) {
        stopCapturePolling()
        return
      }
      capturePollTimer = setTimeout(() => void pollCaptureSession(flowVersion), 2000)
    }
    catch (e: any) {
      if (!isCaptureFlowActive(flowVersion))
        return
      captureError.value = e.response?.data?.error || e.message || '查询抓取状态失败'
      capturePollTimer = setTimeout(() => void pollCaptureSession(flowVersion), 2000)
    }
    finally {
      captureChecking.value = false
    }
  })()
  capturePollInFlight = current
  try {
    await current
  }
  finally {
    if (capturePollInFlight === current)
      capturePollInFlight = undefined
  }
}

async function loadCaptureConfig() {
  try {
    const { data } = await api.get('/api/capture/config', { skipErrorToast: true } as any)
    captureEnabled.value = data?.ok ? data.data?.enabled !== false : true
  }
  catch {
    captureEnabled.value = true
  }
}

async function cancelCaptureSession() {
  stopCapturePolling()
  const flowId = captureFlow.value?.id
  captureFlow.value = null
  if (flowId) {
    try {
      await api.delete(`/api/capture/sessions/${flowId}`, { skipErrorToast: true } as any)
    }
    catch {}
  }
}

function resetCapture() {
  captureFlowVersion += 1
  stopCapturePolling()
  const flowId = captureFlow.value?.id
  captureFlow.value = null
  captureError.value = ''
  captureCopiedField.value = ''
  captureCompleting.value = false
  if (flowId) {
    void api.delete(`/api/capture/sessions/${flowId}`, { skipErrorToast: true } as any).catch(() => undefined)
  }
}

async function startCaptureSession() {
  captureLoading.value = true
  captureError.value = ''
  await cancelCaptureSession()
  const flowVersion = ++captureFlowVersion
  try {
    const { data } = await api.post('/api/capture/sessions', {
      platform: capturePlatform.value,
      accountId: props.editData?.id || '',
    }, { timeout: 35000 })
    if (!data?.ok || !data.data)
      throw new Error(data?.error || '启动抓取失败')
    if (flowVersion !== captureFlowVersion)
      return
    captureFlow.value = data.data
    void pollCaptureSession(flowVersion)
  }
  catch (e: any) {
    if (flowVersion !== captureFlowVersion)
      return
    captureError.value = e.response?.data?.error || e.message || '启动抓取失败'
  }
  finally {
    captureLoading.value = false
  }
}

async function completeCaptureAccount() {
  if (!captureFlow.value || captureCompleting.value)
    return
  captureCompleting.value = true
  captureError.value = ''
  try {
    const { data } = await api.post(`/api/capture/sessions/${captureFlow.value.id}/complete`, {
      name: captureAccountName.value.trim(),
    }, { timeout: 35000 })
    if (!data?.ok)
      throw new Error(data?.error || (props.editData ? '更新账号失败' : '添加账号失败'))
    stopCapturePolling()
    captureFlow.value = null
    emit('saved')
    close()
  }
  catch (e: any) {
    captureError.value = e.response?.data?.error || e.message || (props.editData ? '更新账号失败' : '添加账号失败')
    if (e.response?.data?.code === 'DUPLICATE_CAPTURE_ACCOUNT') {
      stopCapturePolling()
      captureFlow.value = null
    }
  }
  finally {
    captureCompleting.value = false
  }
}

async function copyCaptureValue(field: 'host' | 'port') {
  const host = captureFlow.value?.publicInfo.host || ''
  const port = captureFlow.value?.publicInfo.mitmPort || 0
  if (!host || !port)
    return
  const value = field === 'host' ? host : String(port)
  try {
    let copied = false
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value)
        copied = true
      }
      catch {}
    }
    if (!copied) {
      const textarea = document.createElement('textarea')
      textarea.value = value
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      copied = document.execCommand('copy')
      textarea.remove()
    }
    if (!copied)
      throw new Error('copy failed')
    captureCopiedField.value = field
    setTimeout(() => {
      if (captureCopiedField.value === field)
        captureCopiedField.value = ''
    }, 1800)
  }
  catch {
    captureError.value = '复制失败，请手动填写代理地址和端口'
  }
}

function close() {
  resetWxLogin()
  resetQqLogin()
  resetCapture()
  emit('close')
}

watch(() => props.show, (newVal) => {
  if (newVal) {
    errorMessage.value = ''
    activeLoginTab.value = 'code'
    resetWxLogin()
    resetCapture()
    captureAccountName.value = props.editData?.name || ''
    capturePlatform.value = props.editData?.platform === 'wx' ? 'wx' : 'qq'
    void loadWxChannels()
    void loadLoginSettings()
    void loadCaptureConfig()
    if (props.editData) {
      form.name = props.editData.name || ''
      form.code = props.editData.code || ''
      form.platform = props.editData.platform || 'qq'
    }
    else {
      form.name = ''
      form.code = ''
      form.platform = 'qq'
    }
  }
})

watch(activeLoginTab, (tab) => {
  if (tab === 'wx_qr' && wechatQrLoginEnabled.value && !wxTaskId.value)
    void startWxLogin()
  else if (tab === 'wx_qr' && !wechatQrLoginEnabled.value)
    activeLoginTab.value = 'code'
  else if (tab === 'qq_qr' && qqQrLoginEnabled.value && !qqTaskId.value)
    void startQqLogin()
  else if (tab === 'qq_qr' && !qqQrLoginEnabled.value)
    activeLoginTab.value = 'code'
  if (tab !== 'wx_qr')
    resetWxLogin()
  if (tab !== 'qq_qr')
    resetQqLogin()
  if (tab !== 'capture')
    resetCapture()
})

watch(() => form.name, (name) => {
  clearQrNameSubmitTimer()
  if (!name.trim())
    return
  const platform = activeLoginTab.value === 'wx_qr'
    ? 'wx'
    : activeLoginTab.value === 'qq_qr' ? 'qq' : undefined
  if (!platform || !(platform === 'wx' ? wxPendingCode : qqPendingCode))
    return
  qrNameSubmitTimer = setTimeout(() => void submitPendingQrAccount(platform), 800)
})

onBeforeUnmount(() => {
  resetWxLogin()
  resetQqLogin()
  resetCapture()
})
</script>

<template>
  <NModal
    :show="show"
    :mask-closable="!loading && !wxLoading && !qqLoading"
    :close-on-esc="!loading && !wxLoading && !qqLoading"
    @update:show="value => !value && close()"
  >
    <NCard
      class="account-modal-card"
      :title="editData ? '编辑账号' : '添加账号'"
      :bordered="false"
      :closable="!loading && !wxLoading && !qqLoading"
      @close="close"
    >
      <div class="account-modal-content dialog-scroll overflow-y-auto">
        <!-- 错误信息 -->
        <div v-if="errorMessage" class="mb-4 rounded-xl p-3 text-sm" style="background: rgba(239, 68, 68, 0.1); color: #ef4444">
          {{ errorMessage }}
        </div>

        <NTabs v-if="loginSettingsLoaded" v-model:value="activeLoginTab" class="mb-4" type="line">
          <NTab name="code">
            输入 Code 登录
          </NTab>
          <NTab v-if="wechatQrLoginEnabled" name="wx_qr">
            微信扫码登录
          </NTab>
          <NTab v-if="qqQrLoginEnabled" name="qq_qr">
            QQ扫码登录
          </NTab>
          <NTab name="capture">
            抓包登录
          </NTab>
        </NTabs>

        <div v-if="activeLoginTab === 'code'" class="space-y-4">
          <BaseInput
            v-if="!editData"
            v-model="form.name"
            label="账号备注（必填）"
            placeholder="请输入账号备注"
            class="farm-input"
          />

          <BaseTextarea
            v-model="form.code"
            label="Code"
            placeholder="请输入登录 Code"
            :rows="3"
            class="farm-input"
          />

          <NRadioGroup v-if="!editData" v-model:value="form.platform" name="account-platform">
            <div class="flex gap-5">
              <NRadio value="qq">
                QQ 小程序
              </NRadio>
              <NRadio value="wx">
                微信小程序
              </NRadio>
            </div>
          </NRadioGroup>

          <div class="flex justify-end gap-2 pt-4">
            <BaseButton variant="outline" @click="close">
              取消
            </BaseButton>
            <BaseButton variant="primary" :loading="loading" @click="submitManual">
              {{ editData ? '保存' : '添加' }}
            </BaseButton>
          </div>
        </div>
        <div v-else-if="activeLoginTab === 'wx_qr'" class="space-y-4" role="tabpanel" aria-label="微信扫码登录">
          <BaseInput
            v-model="form.name"
            label="账号备注（可留空）"
            placeholder="留空时使用微信昵称"
            class="farm-input"
          />
          <div class="space-y-1.5">
            <BaseSelect
              v-model="wxChannel"
              label="扫码渠道"
              placeholder="请选择扫码渠道"
              :options="wxChannelOptions"
              :disabled="wxLoading"
              @change="onWxChannelChange"
            />
            <p v-if="wxChannelDescription" class="text-xs" :style="{ color: 'var(--theme-text)', opacity: 0.65 }">
              {{ wxChannelDescription }}
            </p>
            <p v-if="!wxActiveChannelCanRefresh" class="text-xs text-amber-600">
              当前渠道为一次性票据，掉线后需重新扫码
            </p>
          </div>
          <div class="min-h-64 flex flex-col items-center justify-center gap-3">
            <div v-if="wxQrUrl" class="bg-white p-2">
              <img :src="wxQrUrl" alt="微信登录二维码" class="h-52 w-52">
            </div>
            <div v-else class="h-52 w-52 flex items-center justify-center text-sm opacity-60">
              {{ wxLoading ? '正在获取二维码...' : '二维码不可用' }}
            </div>
            <p class="text-sm" :style="{ color: 'var(--theme-text)' }">
              {{ wxStatus }}
            </p>
            <p v-if="wxError" class="text-sm text-red-500">
              {{ wxError }}
            </p>
          </div>
          <div class="flex justify-end gap-2">
            <BaseButton variant="outline" @click="startWxLogin">
              刷新二维码
            </BaseButton>
            <BaseButton variant="outline" @click="close">
              取消
            </BaseButton>
          </div>
        </div>
        <div v-else-if="activeLoginTab === 'qq_qr'" class="space-y-4" role="tabpanel" aria-label="QQ扫码登录">
          <BaseInput
            v-model="form.name"
            label="账号备注（可留空）"
            placeholder="留空时使用 QQ 昵称"
            class="farm-input"
          />
          <div class="min-h-64 flex flex-col items-center justify-center gap-3">
            <div v-if="qqQrUrl" class="bg-white p-2">
              <img :src="qqQrUrl" alt="QQ登录二维码" class="h-52 w-52">
            </div>
            <div v-else class="h-52 w-52 flex items-center justify-center text-sm opacity-60">
              {{ qqLoading ? '正在获取二维码...' : '二维码不可用' }}
            </div>
            <p class="text-sm" :style="{ color: 'var(--theme-text)' }">
              {{ qqStatus }}
            </p>
            <p v-if="qqError" class="text-sm text-red-500">
              {{ qqError }}
            </p>
          </div>
          <div class="flex justify-end gap-2">
            <BaseButton variant="outline" :loading="qqLoading" @click="startQqLogin">
              刷新二维码
            </BaseButton>
            <BaseButton variant="outline" @click="close">
              取消
            </BaseButton>
          </div>
        </div>
        <div v-else-if="activeLoginTab === 'capture'" class="space-y-4" role="tabpanel" aria-label="抓包登录">
          <BaseInput
            v-model="captureAccountName"
            label="账号备注（可留空）"
            placeholder="留空则使用默认账号名"
            class="farm-input"
            :disabled="!!captureFlow"
          />

          <div class="flex flex-col gap-1.5">
            <label class="text-sm font-medium">平台</label>
            <NRadioGroup v-model:value="capturePlatform" name="capture-platform">
              <div class="flex gap-5">
                <NRadio value="qq" :disabled="!!captureFlow">
                  QQ 小程序
                </NRadio>
                <NRadio value="wx" :disabled="!!captureFlow">
                  微信小程序
                </NRadio>
              </div>
            </NRadioGroup>
          </div>

          <p v-if="!captureEnabled" class="text-sm text-red-500">
            抓包登录未启用，请在系统设置中开启后再试
          </p>
          <p v-if="captureError" class="text-sm text-red-500">
            {{ captureError }}
          </p>

          <div v-if="!captureFlow" class="flex flex-col items-center gap-3 py-4">
            <p class="text-center text-sm opacity-70">
              先点“开始抓取”，再按提示装证书、设手机 Wi-Fi 代理、重开农场
            </p>
            <BaseButton variant="primary" :loading="captureLoading" :disabled="!captureEnabled" @click="startCaptureSession">
              开始抓取
            </BaseButton>
          </div>

          <template v-else>
            <div class="rounded-lg px-3 py-3 text-sm" style="background: rgba(16, 185, 129, 0.1)">
              <div class="text-xs opacity-60">
                当前步骤
              </div>
              <div class="mt-1 break-words font-semibold">
                {{ captureCurrentStep }}
              </div>
              <div class="mt-1 break-words text-xs opacity-70">
                下一步：{{ captureNextStep }}
              </div>
            </div>

            <div class="grid grid-cols-2 gap-2 text-sm">
              <div class="min-w-0 flex items-center justify-between gap-1 rounded-lg border px-3 py-3">
                <div class="min-w-0">
                  <div class="text-xs opacity-60">
                    代理服务器
                  </div>
                  <div class="mt-1 break-all font-semibold">
                    {{ captureFlow.publicInfo.host || '-' }}
                  </div>
                </div>
                <BaseButton
                  variant="ghost"
                  size="sm"
                  :title="captureCopiedField === 'host' ? '已复制' : '复制代理服务器'"
                  class="flex-none !px-2"
                  @click="copyCaptureValue('host')"
                >
                  {{ captureCopiedField === 'host' ? '已复制' : '复制' }}
                </BaseButton>
              </div>
              <div class="min-w-0 flex items-center justify-between gap-1 rounded-lg border px-3 py-3">
                <div class="min-w-0">
                  <div class="text-xs opacity-60">
                    代理端口
                  </div>
                  <div class="mt-1 font-semibold">
                    {{ captureFlow.publicInfo.mitmPort || '-' }}
                  </div>
                </div>
                <BaseButton
                  variant="ghost"
                  size="sm"
                  :title="captureCopiedField === 'port' ? '已复制' : '复制代理端口'"
                  class="flex-none !px-2"
                  @click="copyCaptureValue('port')"
                >
                  {{ captureCopiedField === 'port' ? '已复制' : '复制' }}
                </BaseButton>
              </div>
            </div>

            <div v-if="captureFlow.publicInfo.addresses?.length > 1" class="rounded-lg border p-3 text-sm">
              <div class="mb-2 text-xs opacity-60">
                全部可用地址（按当前网络环境选择，代理端口相同）
              </div>
              <div class="space-y-1.5">
                <div
                  v-for="item in captureFlow.publicInfo.addresses"
                  :key="item.address"
                  class="flex items-center justify-between gap-2"
                >
                  <span class="min-w-0 break-all font-mono text-xs">
                    {{ item.address }}:{{ captureFlow.publicInfo.mitmPort }}
                  </span>
                  <span class="flex-none rounded px-1.5 py-0.5 text-[10px] font-medium">
                    {{ item.kind === 'tailscale' ? 'Tailscale' : item.kind === 'lan' ? '局域网' : item.kind === 'panel' ? '面板地址' : '其他' }}
                  </span>
                </div>
              </div>
            </div>

            <div class="rounded-lg bg-gray-50 p-3 text-sm dark:bg-gray-800">
              <div class="flex items-center justify-between gap-3">
                <span>Code</span>
                <span :class="captureFlow.codeCaptured ? 'text-green-600 dark:text-green-400' : 'text-amber-600 dark:text-amber-400'">
                  {{ captureFlow.codeCaptured ? '已抓到 Code' : '等待中' }}
                </span>
              </div>
              <div v-if="captureFlow.platform === 'qq'" class="mt-2 flex items-center justify-between gap-3">
                <span>好友 GID</span>
                <span>{{ captureFlow.friendCount }} 个</span>
              </div>
              <div class="mt-2 flex items-center justify-between gap-3">
                <span>剩余时间</span>
                <span>{{ captureFlow.publicInfo.remainingSec }} 秒</span>
              </div>
            </div>

            <div class="flex flex-wrap justify-end gap-2">
              <BaseButton
                variant="secondary"
                size="sm"
                :href="captureFlow.publicInfo.certificateUrl"
              >
                打开证书
              </BaseButton>
              <BaseButton variant="outline" size="sm" @click="cancelCaptureSession">
                取消抓取
              </BaseButton>
              <BaseButton
                v-if="captureFlow.codeCaptured"
                variant="primary"
                size="sm"
                :loading="captureCompleting"
                @click="completeCaptureAccount"
              >
                {{ editData ? '立即更新' : '完成添加' }}
              </BaseButton>
            </div>
          </template>
        </div>
      </div>
    </NCard>
  </NModal>
</template>

<style scoped>
.account-modal-card {
  width: min(448px, calc(100vw - 32px));
}

.account-modal-content {
  max-height: calc(90vh - 100px);
}
</style>
