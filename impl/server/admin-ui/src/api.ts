// API 客户端：统一 envelope 解包 + token 注入 + 401 跳登录。
// 服务端契约：成功 {code:0, data}；失败非 2xx + {code, message, error_code}。
import axios, { type AxiosRequestConfig } from 'axios'
import { message } from 'ant-design-vue'

const http = axios.create({
  baseURL: '/api/admin',
  timeout: 15_000, // 默认 15s；生成/重跑类接口单独覆盖为 5 分钟
})

// 身份来自 Veritix 隧道注入的签名头，浏览器不保存任何 token。
// 401 = 没有经过 Veritix 客户端/隧道，或签名不合法。
http.interceptors.response.use(
  (resp) => {
    const body = resp.data
    // 契约：HTTP 200 + code:0 视为成功，data 直接透出
    if (body && typeof body === 'object' && 'code' in body) {
      if (body.code === 0) return body.data
      message.error(body.message || '请求失败')
      return Promise.reject(new Error(body.message || '请求失败'))
    }
    return body
  },
  (err) => {
    const status: number | undefined = err.response?.status
    const data = err.response?.data
    if (status === 401) {
      message.error('未通过 Veritix 身份校验，请通过 Veritix 客户端访问')
    } else if (status === 403 && data?.error_code === 'FORBIDDEN') {
      message.error('需要管理员权限')
    } else if (data?.message) {
      message.error(data.message)
    } else if (err.code === 'ECONNABORTED') {
      message.error('请求超时，请稍后重试')
    } else {
      message.error(`请求失败（${status ?? '网络错误'}）`)
    }
    return Promise.reject(err)
  },
)

// ---- 类型（与后端 admin API 契约一致；键名精确 snake_case） ----

export interface AdminUser {
  user_id: string
  username: string
  role: 'user' | 'admin'
  status: 'normal' | 'banned'
  banned_reason: string | null
  created_at: number
  quota_word_daily: number | null
  today_word_lookups: number
}

export interface AdminMe {
  user_id: string
  username: string
  role: string
}

export interface UsageRow {
  user_id: string | null
  endpoint: string
  calls: number
  prompt_tokens: number
  completion_tokens: number
}

/** 段落（编辑请求与详情响应共用）：order_index 1 起（响应侧派生） */
export interface ArticleParagraph {
  order_index: number
  english_text: string
  chinese_translation: string
}

/** 异常槽位行（GET /api/admin/slots）：error/rejected——error 无文章行，articles 视角不可见。 */
export interface ErrorSlotRow {
  id: number
  slot_index: number
  difficulty: string
  status: string
  article_id: number | null
  thread_id: string
  /** 失败/拒绝具体原因（引擎写入 batch_slots.error_message；含违规条目/命中内容/来源 URL）。 */
  error_message: string | null
  updated_at: string
}

/** 文章列表行（文章视角）：articles 白名单列 + review 行 + 所属槽位 + 现指向标记。 */
export interface ArticleListItem {
  id: number
  run_date: string
  difficulty: string
  category: string
  title_en: string
  title_zh: string
  source_url: string | null
  paragraph_count: number
  created_at: string
  slot_id: number | null
  slot_index: number | null
  /** 文章是否为所属槽位当前指向（补生成替换后旧文为 false，不可再审核）。 */
  is_current: boolean
  review: SlotReview | null
}

/** 文章列表响应：分页 items + 全量条数 + 时间段统计（不含 status 筛选）。 */
export interface ArticleListResult {
  items: ArticleListItem[]
  total: number
  stats: {
    total: number
    pending_review: number
    approved: number
    rejected: number
    /** 异常槽位数（非 success——error/rejected 无文章行，articles 视角不可见）。 */
    error_slots: number
  }
}

/** 当前文章的最新审核行。 */
export interface SlotReview {
  id: number
  status: string
  reject_reason: string | null
  reviewed_by: string | null
  reviewed_at: string | null
}

/** 同槽全部 review 行（含当前行）倒序（新 → 旧）；关联 article_id（契约不含 id）。 */
export interface ReviewHistoryItem {
  article_id: number
  status: string
  reject_reason: string | null
  reviewed_by: string | null
  reviewed_at: string | null
}

/** 文章详情：articles 全行 + 段落 + review 行 + 同槽审核历史 + 所属槽位（slot_id/slot_index）。 */
export interface ArticleDetail {
  id: number
  batch_id: number
  category: string
  title_en: string
  title_zh: string
  source_url: string | null
  paragraph_count: number
  path: string
  run_date: string
  paragraphs: ArticleParagraph[]
  review: SlotReview | null
  history: ReviewHistoryItem[]
  slot_id: number | null
  slot_index: number | null
}

// ---- 接口函数 ----

export const api = {
  me: () => http.get<unknown, AdminMe>('/me'),

  listUsers: () => http.get<unknown, AdminUser[]>('/users'),

  banUser: (userId: string, reason: string) =>
    http.post<unknown, unknown>(`/users/${encodeURIComponent(userId)}/ban`, { reason }),

  unbanUser: (userId: string) =>
    http.post<unknown, unknown>(`/users/${encodeURIComponent(userId)}/unban`, {}),

  setQuota: (userId: string, wordDaily: number | null) =>
    http.put<unknown, unknown>(`/users/${encodeURIComponent(userId)}/quota`, {
      word_daily: wordDaily,
    }),

  setRole: (userId: string, role: 'user' | 'admin') =>
    http.put<unknown, unknown>(`/users/${encodeURIComponent(userId)}/role`, { role }),

  usage: () => http.get<unknown, UsageRow[]>('/usage'),

  // ---- 文章列表 / 详情 / 编辑 ----

  /** 文章视角分页列表：时间段（run_date）+ 可选状态过滤 + 白名单排序 + 统计。 */
  listArticles: (params: {
    start_date?: string
    end_date?: string
    status?: string
    page?: number
    page_size?: number
    sort_by?: string
    sort_dir?: 'asc' | 'desc'
  }) => http.get<unknown, ArticleListResult>('/articles', { params }),

  /** 异常槽位列表（时间段内非 success：error/rejected——含无文章行的 error 槽）。 */
  errorSlots: (start_date: string, end_date: string) =>
    http.get<unknown, { items: ErrorSlotRow[] }>('/slots', { params: { start_date, end_date } }),

  /** 文章详情：articles 全行 + 段落 + review + 所属槽位。 */
  getArticleDetail: (id: number) => http.get<unknown, ArticleDetail>(`/articles/${id}`),

  /** 审核期编辑（仅 pending_review；服务端整体替换标题 + 段落，按请求序重编序号）。 */
  updateArticle: (
    id: number,
    payload: { title: string; paragraphs: ArticleParagraph[] },
  ) => http.put<unknown, unknown>(`/articles/${id}`, payload),

  approveArticle: (id: number) =>
    http.post<unknown, unknown>(`/articles/${id}/approve`, {}),

  /** 拒绝触发补生成可达分钟级（LLM 预算），与服务端契约一致的 5 分钟超时。 */
  rejectArticle: (id: number, reason?: string) =>
    http.post<unknown, unknown>(
      `/articles/${id}/reject`,
      { reason },
      { timeout: 300_000 },
    ),

  /**
   * 失败/被拒槽位重跑（SSE）：服务端分钟级同步生成（WebView/LLM），进度流回传——
   * progress 事件（stage: start/step/success/error + detail），done/心跳保活。
   * 错误（守卫 400 等）为 JSON envelope，throw 给调用方展示。
   */
  retrySlot: async (
    id: number,
    onProgress: (p: { stage: string; detail?: string }) => void,
  ): Promise<void> => {
    const res = await fetch(`/api/admin/slots/${id}/retry`, {
      method: 'POST',
      headers: { Accept: 'text/event-stream' },
    })
    if (!res.ok) {
      let msg = `HTTP ${res.status}`
      try { msg = (await res.json())?.message ?? msg } catch { /* 非 JSON */ }
      throw new Error(msg)
    }
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const lines = frame.split('\n')
        const event = (lines.find((l) => l.startsWith('event:')) ?? '').slice(6).trim()
        const data = (lines.find((l) => l.startsWith('data:')) ?? '').slice(5).trim()
        if (event === 'progress') onProgress(JSON.parse(data))
        else if (event === 'error') {
          throw new Error(JSON.parse(data).message ?? '重跑失败')
        }
        // done / 心跳注释帧：无动作（连接保持，服务端完成即关流）
      }
    }
  },

  /** 手动补生成可达分钟级（15 篇 × LLM 串行），axios timeout 放宽到 5 分钟。 */
  generateArticles: (date: string, opts?: AxiosRequestConfig) =>
    http.post<unknown, unknown>('/articles/generate', { date }, { timeout: 300_000, ...opts }),
}
