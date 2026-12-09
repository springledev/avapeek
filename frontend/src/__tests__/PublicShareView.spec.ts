import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/lib/auth-storage', () => ({
  getSessionItem: vi.fn<(key: string) => string | null>(() => null),
  setSessionItem: vi.fn<(key: string, value: string) => void>(),
  removeSessionItem: vi.fn<(key: string) => void>(),
  clearSession: vi.fn<() => void>(),
  setPendingInviteToken: vi.fn<(token: string) => void>(),
  removePendingInviteToken: vi.fn<() => void>(),
  setStaySignedIn: vi.fn<(value: boolean) => void>(),
}))

const fetchSharePage = vi.hoisted(() => vi.fn<(token: string, page?: number) => Promise<unknown>>())
vi.mock('@/services/publicShare', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/publicShare')>()),
  fetchSharePage,
}))

import router from '@/router'
import PublicShareView from '@/views/PublicShareView.vue'
import { MSG } from '@/lib/messages'
import { generateDEK } from '@/crypto/keychain'
import { exportKeyToFragment } from '@/utils/fragmentKey'

const TOKEN = 'b'.repeat(43)

async function visit(hash: string) {
  window.history.replaceState(null, '', `/s/${TOKEN}${hash}`)
  await router.push(`/s/${TOKEN}${hash}`)
  await router.isReady()
  const wrapper = mount(PublicShareView, { global: { plugins: [router] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  fetchSharePage.mockReset()
  document.head.querySelectorAll('meta[name="referrer"]').forEach((m) => m.remove())
})

describe('PublicShareView', () => {
  it('opens for a logged-out visitor without redirecting to login', async () => {
    fetchSharePage.mockRejectedValue({ response: { status: 404 } })
    const wrapper = await visit(`#k=${await exportKeyToFragment(await generateDEK())}`)

    expect(router.currentRoute.value.name).toBe('public-share')
    expect(router.currentRoute.value.params.token).toBe(TOKEN)
    expect(fetchSharePage).toHaveBeenCalledWith(TOKEN, 1)
    expect(wrapper.find('[data-test="share-not-found"]').exists()).toBe(true)
    expect(wrapper.text()).toContain(MSG.publicShareNotFound)
    expect(wrapper.text()).not.toMatch(/sign in|log in/i)
  })

  it('asks for the full link when the key fragment is missing', async () => {
    const wrapper = await visit('')

    expect(wrapper.find('[data-test="share-missing-key"]').exists()).toBe(true)
    expect(fetchSharePage).not.toHaveBeenCalled()
  })

  it('sets a no-referrer policy while open', async () => {
    const wrapper = await visit('')

    expect(document.head.querySelector('meta[name="referrer"]')?.getAttribute('content')).toBe(
      'no-referrer',
    )
    wrapper.unmount()
  })
})
