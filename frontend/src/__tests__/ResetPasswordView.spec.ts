import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createWebHistory } from 'vue-router'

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

vi.mock('@/services/account-recovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/account-recovery')>()
  return {
    AccountRecoveryError: actual.AccountRecoveryError,
    recoverWithKey: vi.fn<typeof actual.recoverWithKey>(),
    previewReset: vi.fn<typeof actual.previewReset>(),
    completeAdminReset: vi.fn<typeof actual.completeAdminReset>(),
  }
})

import {
  AccountRecoveryError,
  completeAdminReset,
  previewReset,
  recoverWithKey,
} from '@/services/account-recovery'
import { generateRecoveryKey } from '@/crypto/recovery'
import ResetPasswordView from '@/views/ResetPasswordView.vue'

const TOKEN = 'a'.repeat(64)

async function mountView(path: string) {
  setActivePinia(createPinia())
  const router = createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/reset-password', component: ResetPasswordView },
      { path: '/login', component: { template: '<div>login</div>' } },
    ],
  })
  await router.push(path)
  await router.isReady()
  const wrapper = mount(ResetPasswordView, { global: { plugins: [router] } })
  await flushPromises()
  return { wrapper, router }
}

function submitButton(wrapper: Awaited<ReturnType<typeof mountView>>['wrapper']) {
  return wrapper.find('button[type="submit"]')
}

describe('ResetPasswordView', () => {
  beforeEach(() => {
    vi.mocked(recoverWithKey).mockReset()
    vi.mocked(previewReset).mockReset()
    vi.mocked(completeAdminReset).mockReset()
  })

  describe('with a recovery key', () => {
    it('sets a new password and goes to sign in with the lost album count', async () => {
      vi.mocked(recoverWithKey).mockResolvedValue({ lostAlbumCount: 2 })
      const recoveryKey = generateRecoveryKey()
      const { wrapper, router } = await mountView('/reset-password')

      expect(wrapper.text()).toContain('Forgot your password?')
      expect(wrapper.text()).toContain(
        'No recovery key? Ask the person who runs your Avapeek to send you a reset link.',
      )

      await wrapper.find('#reset-email').setValue('ana@example.com')
      await wrapper.find('#reset-recovery-key').setValue(recoveryKey)
      await wrapper.find('#reset-new-password').setValue('new-password')
      await wrapper.find('#reset-new-password-confirmation').setValue('new-password')
      await wrapper.find('form').trigger('submit.prevent')
      await flushPromises()

      expect(recoverWithKey).toHaveBeenCalledWith({
        email: 'ana@example.com',
        recoveryKey,
        newPassword: 'new-password',
      })
      expect(router.currentRoute.value.path).toBe('/login')
      expect(router.currentRoute.value.query).toEqual({ reset: 'recovered', lost: '2' })
    })

    it('shows a malformed key and mismatched passwords without calling the server', async () => {
      const { wrapper } = await mountView('/reset-password')

      await wrapper.find('#reset-email').setValue('ana@example.com')
      await wrapper.find('#reset-recovery-key').setValue('nope')
      await wrapper.find('form').trigger('submit.prevent')
      expect(wrapper.find('[role="alert"]').text()).toContain("doesn’t look like a recovery key")

      await wrapper.find('#reset-recovery-key').setValue(generateRecoveryKey())
      await wrapper.find('#reset-new-password').setValue('new-password')
      await wrapper.find('#reset-new-password-confirmation').setValue('other-password')
      await wrapper.find('form').trigger('submit.prevent')
      expect(wrapper.find('[role="alert"]').text()).toBe("The new passwords don't match.")
      expect(recoverWithKey).not.toHaveBeenCalled()
    })

    it('shows the server answer and keeps the form for another try', async () => {
      vi.mocked(recoverWithKey).mockRejectedValue(
        new AccountRecoveryError("That recovery key doesn't match this account."),
      )
      const { wrapper, router } = await mountView('/reset-password')

      await wrapper.find('#reset-email').setValue('ana@example.com')
      await wrapper.find('#reset-recovery-key').setValue(generateRecoveryKey())
      await wrapper.find('#reset-new-password').setValue('new-password')
      await wrapper.find('#reset-new-password-confirmation').setValue('new-password')
      await wrapper.find('form').trigger('submit.prevent')
      await flushPromises()

      expect(wrapper.find('[role="alert"]').text()).toBe(
        "That recovery key doesn't match this account.",
      )
      expect(router.currentRoute.value.path).toBe('/reset-password')
    })
  })

  describe('with a reset link', () => {
    it('strips the token from the address bar and previews the account', async () => {
      vi.mocked(previewReset).mockResolvedValue({
        email: 'ana@example.com',
        display_name: 'Ana',
        has_recovery_key: false,
      })
      const { wrapper } = await mountView(`/reset-password#t=${TOKEN}`)

      expect(window.location.hash).toBe('')
      expect(window.location.href).not.toContain(TOKEN)
      expect(previewReset).toHaveBeenCalledWith(TOKEN)
      expect(wrapper.text()).toContain('ana@example.com')
      expect(wrapper.find('[data-testid="reset-warning"]').text()).toContain(
        'Resetting creates new encryption keys.',
      )
      expect(wrapper.find('[data-testid="use-recovery-key"]').exists()).toBe(false)
    })

    it('only resets once "I understand" is ticked', async () => {
      vi.mocked(previewReset).mockResolvedValue({
        email: 'ana@example.com',
        display_name: 'Ana',
        has_recovery_key: false,
      })
      vi.mocked(completeAdminReset).mockResolvedValue()
      const { wrapper, router } = await mountView(`/reset-password#t=${TOKEN}`)

      await wrapper.find('#reset-link-password').setValue('new-password')
      await wrapper.find('#reset-link-password-confirmation').setValue('new-password')
      expect(submitButton(wrapper).attributes('disabled')).toBeDefined()
      await wrapper.find('form').trigger('submit.prevent')
      await flushPromises()
      expect(completeAdminReset).not.toHaveBeenCalled()

      await wrapper.find('[data-testid="reset-understood"]').setValue(true)
      expect(submitButton(wrapper).attributes('disabled')).toBeUndefined()
      await wrapper.find('form').trigger('submit.prevent')
      await flushPromises()

      expect(completeAdminReset).toHaveBeenCalledWith({ token: TOKEN, newPassword: 'new-password' })
      expect(router.currentRoute.value.path).toBe('/login')
      expect(router.currentRoute.value.query).toEqual({ reset: 'new-keys' })
    })

    it('offers the recovery key instead when the account has one', async () => {
      vi.mocked(previewReset).mockResolvedValue({
        email: 'ana@example.com',
        display_name: 'Ana',
        has_recovery_key: true,
      })
      const { wrapper } = await mountView(`/reset-password#t=${TOKEN}`)

      expect(wrapper.text()).toContain('You have a recovery key. Use it instead to keep everything.')
      await wrapper.find('[data-testid="use-recovery-key"]').trigger('click')

      expect(wrapper.text()).toContain('Forgot your password?')
      expect((wrapper.find('#reset-email').element as HTMLInputElement).value).toBe(
        'ana@example.com',
      )
    })

    it('explains an invalid or expired link', async () => {
      vi.mocked(previewReset).mockRejectedValue(
        new AccountRecoveryError('This reset link is invalid or has expired.'),
      )
      const { wrapper } = await mountView(`/reset-password#t=${TOKEN}`)

      expect(wrapper.text()).toContain('This link no longer works')
      expect(wrapper.text()).toContain('This reset link is invalid or has expired.')
    })

    it('does not send a malformed token to the server', async () => {
      const { wrapper } = await mountView('/reset-password#t=short')

      expect(previewReset).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('This link no longer works')
    })
  })
})
