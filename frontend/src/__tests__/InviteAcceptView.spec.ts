import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createWebHistory } from 'vue-router'
import type { AxiosResponse } from 'axios'

vi.mock('@/services/api', () => ({
  api: {
    get: vi.fn<(url: string) => Promise<unknown>>(),
    post: vi.fn<(url: string, data?: unknown) => Promise<unknown>>(),
  },
  default: {
    setAuthToken: vi.fn<(token: string) => void>(),
    clearAuthToken: vi.fn<() => void>(),
  },
}))

vi.mock('@/lib/auth-storage', () => ({
  getSessionItem: vi.fn<(key: string) => string | null>(() => null),
  setSessionItem: vi.fn<(key: string, value: string) => void>(),
  removeSessionItem: vi.fn<(key: string) => void>(),
  clearSession: vi.fn<() => void>(),
  setPendingInviteToken: vi.fn<(token: string) => void>(),
  removePendingInviteToken: vi.fn<() => void>(),
  setStaySignedIn: vi.fn<(value: boolean) => void>(),
}))

import { api } from '@/services/api'
import { useAuthStore } from '@/stores/auth'
import InviteAcceptView from '@/views/InviteAcceptView.vue'

import { encryptString } from '@/crypto/encrypt'
import { buildKeyFragment, exportKeyToBase64Url } from '@/utils/fragmentKey'

const TOKEN = 'a'.repeat(64)

/** An invite name sealed with a fresh key, plus the `#k=` fragment that opens it. */
async function sealedInviteName(name: string) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ])
  const sealed = await encryptString(name, key)
  const fragment = buildKeyFragment(await exportKeyToBase64Url(key))
  return { enc: sealed.encrypted, iv: sealed.iv, fragment }
}

function ok<T>(data: T): AxiosResponse<T> {
  return { data, status: 200, statusText: 'OK', headers: {}, config: {} as never }
}

async function mountInvite(path: string, signedIn: boolean) {
  setActivePinia(createPinia())
  if (signedIn) {
    useAuthStore().user = {
      id: 1,
      email: 'ana@example.com',
      display_name: 'Ana',
      master_key_salt: 'salt',
      public_key: 'pub',
    }
  }

  const router = createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/invite/:token', component: InviteAcceptView },
      { path: '/login', name: 'login', component: { template: '<div>login</div>' } },
      { path: '/register', name: 'register', component: { template: '<div>register</div>' } },
      { path: '/welcome', component: { template: '<div>welcome</div>' } },
    ],
  })
  router.push(path)
  await router.isReady()

  const wrapper = mount(InviteAcceptView, { global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router }
}

describe('InviteAcceptView', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.mocked(api.get).mockReset()
    vi.mocked(api.post).mockReset()
    vi.mocked(api.get).mockResolvedValue(
      ok({
        data: {
          token: TOKEN,
          child_name_enc: null,
          iv_child_name: null,
          inviter_name: 'Sam',
          role: 'member',
          relationship: 'Aunt',
          expires_at: new Date().toISOString(),
        },
      }),
    )
    vi.mocked(api.post).mockResolvedValue(ok({ data: { child_id: 1, child_slug: 'wren' } }))
  })

  it('shows the child name decrypted with the key from the link fragment', async () => {
    const { enc, iv, fragment } = await sealedInviteName('Wren')
    vi.mocked(api.get).mockResolvedValue(
      ok({
        data: {
          token: TOKEN,
          child_name_enc: enc,
          iv_child_name: iv,
          inviter_name: 'Sam',
          role: 'member',
          relationship: null,
          expires_at: new Date().toISOString(),
        },
      }),
    )

    const { wrapper } = await mountInvite(`/invite/${TOKEN}${fragment}`, false)

    await vi.waitFor(() => expect(wrapper.text()).toContain("Wren's album"))
  })

  it('falls back to "an album" without or with a wrong key', async () => {
    const { enc, iv } = await sealedInviteName('Wren')
    const other = await sealedInviteName('Other')
    vi.mocked(api.get).mockResolvedValue(
      ok({
        data: {
          token: TOKEN,
          child_name_enc: enc,
          iv_child_name: iv,
          inviter_name: 'Sam',
          role: 'member',
          relationship: null,
          expires_at: new Date().toISOString(),
        },
      }),
    )

    const withoutKey = await mountInvite(`/invite/${TOKEN}`, false)
    await vi.waitFor(() => expect(withoutKey.wrapper.text()).toContain('an album'))
    expect(withoutKey.wrapper.text()).not.toContain('Wren')

    sessionStorage.clear()
    const wrongKey = await mountInvite(`/invite/${TOKEN}${other.fragment}`, false)
    await vi.waitFor(() => expect(wrongKey.wrapper.text()).toContain('an album'))
    expect(wrongKey.wrapper.text()).not.toContain('Wren')
  })

  it('sends existing users to sign in and back here ready to accept', async () => {
    const { wrapper, router } = await mountInvite(`/invite/${TOKEN}`, false)

    const signInButton = wrapper
      .findAll('button')
      .find((b) => b.text() === 'I already have an account')
    await signInButton!.trigger('click')
    await flushPromises()

    expect(router.currentRoute.value.query.redirect).toBe(`/invite/${TOKEN}?accept=1`)
  })

  it('accepts straight away after signing in', async () => {
    const { router } = await mountInvite(`/invite/${TOKEN}?accept=1`, true)

    expect(api.post).toHaveBeenCalledWith(`/invites/${TOKEN}/accept`)
    expect(router.currentRoute.value.path).toBe('/welcome')
  })

  it('waits for a tap when the user opens the link while signed in', async () => {
    await mountInvite(`/invite/${TOKEN}`, true)

    expect(api.post).not.toHaveBeenCalled()
  })

  it('is honest that the album stays empty until an admin shares the key', async () => {
    const { wrapper } = await mountInvite(`/invite/${TOKEN}`, true)

    expect(wrapper.text()).toContain('They appear once an album admin approves you')
    expect(wrapper.text()).toContain('until then the album will look empty')
    expect(wrapper.text()).toContain("We'll notify you")
  })
})
