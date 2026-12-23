import type { Attachment, EvidenceItem } from '@yoda/shared'
import type Keycloak from 'keycloak-js'
import { loginLocale } from '~/utils/loginLocale'
import { requireKeycloak, sessionEnded } from '~/utils/session'
import { validateEvidence } from '~/utils/portfolio'
import { validateUpload } from '~/utils/upload'
import { devMockApi } from '~/utils/devMockApi'

export class UploadError extends Error {
  constructor(public key: string) {
    super(key)
  }
}

export function useUpload() {
  const kc = useNuxtApp().$keycloak as Keycloak | null

  async function authHeaders(): Promise<Headers> {
    const $keycloak = requireKeycloak(kc)
    try {
      await $keycloak.updateToken(30)
    } catch {
      // Sign in again only when the session really ended; a refresh that failed while offline (or with Keycloak
      // briefly down) fails just this request, and the page offers a retry.
      if (sessionEnded($keycloak)) {
        await $keycloak.login({ locale: loginLocale(document.cookie) })
        throw new Error('session_expired')
      }
      throw new Error('token_refresh_failed')
    }
    return new Headers({ Authorization: `Bearer ${$keycloak.token}` })
  }

  async function send(url: string, file: File, fields: Record<string, string>): Promise<Attachment> {
    const bad = validateUpload(file)
    if (bad) throw new UploadError(bad)
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) form.append(k, v)
    form.append('file', file, file.name) // file last so fields are parsed first
    const res = await fetch(url, { method: 'POST', headers: await authHeaders(), body: form })
    if (res.status === 413) throw new UploadError('errors.tooLarge')
    if (res.status === 415) throw new UploadError('errors.unsupportedType')
    if (res.status === 403) throw new UploadError('errors.forbidden')
    if (res.status === 404) throw new UploadError('errors.notFound')
    if (!res.ok) throw new UploadError('errors.generic')
    return (await res.json()) as Attachment
  }

  async function upload(
    projectId: string,
    file: File,
    opts: { workItemId?: string; taskId?: string; discussionId?: string; noAi?: boolean } = {},
  ): Promise<Attachment> {
    const fields: Record<string, string> = { noAi: opts.noAi ? 'true' : 'false' }
    if (opts.workItemId) fields.workItemId = opts.workItemId
    if (opts.discussionId) fields.discussionId = opts.discussionId
    if (opts.taskId) fields.taskId = opts.taskId
    return send(`/api/projects/${projectId}/attachments`, file, fields)
  }

  /** Chat upload: the file is attached to the conversation, then referenced by the next message. */
  function uploadToConversation(conversationId: string, file: File, opts: { noAi?: boolean } = {}): Promise<Attachment> {
    return send(`/api/conversations/${conversationId}/attachments`, file, { noAi: opts.noAi ? 'true' : 'false' })
  }

  /** 1.117.11: a result file added to the caller's task draft (the วางผลงาน drop box). */
  function uploadDraftFile(taskId: string, file: File, opts: { noAi?: boolean } = {}): Promise<Attachment> {
    return send(`/api/tasks/${taskId}/draft/files`, file, { noAi: opts.noAi ? 'true' : 'false' })
  }

  /** 1.117.11: remove a draft file the caller uploaded (before submit). */
  async function removeDraftFile(taskId: string, attachmentId: string): Promise<void> {
    const res = await fetch(`/api/tasks/${taskId}/draft/files/${attachmentId}`, { method: 'DELETE', headers: await authHeaders() })
    if (res.status === 403) throw new UploadError('errors.forbidden')
    if (res.status === 404) throw new UploadError('errors.notFound')
    if (!res.ok) throw new UploadError('errors.generic')
  }

  /** Fetches with the bearer token and saves through an object URL (never a token in a URL). */
  async function download(attachmentId: string, fileName: string, conversationId?: string): Promise<void> {
    const path = conversationId
      ? `/api/conversations/${conversationId}/attachments/${attachmentId}/download`
      : `/api/attachments/${attachmentId}/download`
    const res = await fetch(path, { headers: await authHeaders() })
    if (!res.ok) throw new UploadError(res.status === 404 ? 'errors.notFound' : 'errors.generic')
    const url = URL.createObjectURL(await res.blob())
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  }

  /** A project file's bytes (fetched with the bearer token), e.g. to show an image or a log on the defect card. */
  async function fetchBlob(attachmentId: string): Promise<Blob> {
    // Design mockups (`nuxt dev`, /_mockups/...): the page's sample files; always null in a build.
    const mock = devMockApi()
    if (mock) return (await mock(`/attachments/${attachmentId}/download`, { responseType: 'blob' })) as Blob
    const res = await fetch(`/api/attachments/${attachmentId}/download`, { headers: await authHeaders() })
    if (!res.ok) throw new UploadError(res.status === 404 ? 'errors.notFound' : 'errors.generic')
    return res.blob()
  }

  /** A file staff shared with the requester on their own request (D9). */
  async function downloadShared(workItemId: string, shareId: string, fileName: string): Promise<void> {
    const res = await fetch(`/api/me/requests/${workItemId}/shared/${shareId}/download`, { headers: await authHeaders() })
    if (!res.ok) throw new UploadError(res.status === 404 ? 'errors.notFound' : 'errors.generic')
    const url = URL.createObjectURL(await res.blob())
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  }

  /**
   * A library template (runner-step-files §3): `multipart/form-data` with the text fields and, when given, the file
   * (new template, or a new file for one). A refusal's reason (`duplicate_key`, `template_format`, …) is the error key.
   */
  async function saveTemplate<T>(url: string, method: 'POST' | 'PUT', fields: Record<string, string>, file: File | null): Promise<T> {
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) form.append(k, v)
    if (file) form.append('file', file, file.name) // file last so fields are parsed first
    const res = await fetch(url, { method, headers: await authHeaders(), body: form })
    if (res.status === 413) throw new UploadError('errors.tooLarge')
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { reason?: string } | null
      throw new UploadError(body?.reason ? `fileTemplates.error.${body.reason}` : res.status === 403 ? 'errors.forbidden' : 'errors.generic')
    }
    return (await res.json()) as T
  }

  /**
   * A file as evidence in my portfolio (บุคลากรและสมรรถนะ, phase 4). A refusal keeps the server's body as `data`, so
   * `hrErrorKey` names it (`cutoff_passed`, `portfolio_closed`, ...).
   */
  async function sendEvidence(portfolioId: string, file: File, fields: Record<string, string>): Promise<EvidenceItem> {
    const bad = validateEvidence(file)
    if (bad) throw new UploadError(bad)
    const form = new FormData()
    for (const [k, v] of Object.entries(fields)) form.append(k, v)
    form.append('file', file, file.name) // file last so fields are parsed first
    const res = await fetch(`/api/hr/portfolios/${portfolioId}/evidence`, { method: 'POST', headers: await authHeaders(), body: form })
    if (res.status === 413) throw new UploadError('errors.tooLarge')
    if (res.status === 415) throw new UploadError('errors.unsupportedType')
    if (!res.ok) throw Object.assign(new Error('evidence_upload'), { statusCode: res.status, data: await res.json().catch(() => null) })
    return (await res.json()) as EvidenceItem
  }

  /** A library template's file, saved through an object URL. */
  async function downloadTemplate(templateId: string, fileName: string): Promise<void> {
    const res = await fetch(`/api/file-templates/${templateId}/download`, { headers: await authHeaders() })
    if (!res.ok) throw new UploadError(res.status === 404 ? 'errors.notFound' : 'errors.generic')
    const url = URL.createObjectURL(await res.blob())
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  }

  /** Any API file (a deck's .pptx), fetched with the bearer token and saved through an object URL. */
  async function downloadPath(path: string, fileName: string): Promise<void> {
    const res = await fetch(`/api${path}`, { headers: await authHeaders() })
    if (!res.ok) throw new UploadError(res.status === 404 ? 'errors.notFound' : 'errors.generic')
    const url = URL.createObjectURL(await res.blob())
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  }

  return { upload, uploadToConversation, uploadDraftFile, removeDraftFile, sendEvidence, download, downloadShared, fetchBlob, saveTemplate, downloadTemplate, downloadPath }
}
