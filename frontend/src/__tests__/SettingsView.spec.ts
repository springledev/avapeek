import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'

vi.mock('vue-sonner', () => ({
  toast: { success: vi.fn<(m: string) => void>(), error: vi.fn<(m: string) => void>() },
}))

vi.mock('@/services/api', () => ({
  api: {
    get: vi.fn<(url: string) => Promise<unknown>>(),
    delete: vi.fn<(url: string) => Promise<unknown>>(),
  },
}))

vi.mock('@/lib/sign-out', () => ({ signOut: vi.fn<() => Promise<void>>() }))

import pkg from '../../package.json'
import { api } from '@/services/api'
import SettingsView from '@/views/SettingsView.vue'
import { useAuthStore } from '@/stores/auth'

async function mountView(hasRecoveryKey?: boolean) {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().user = {
    id: 1,
    email: 'ana@example.com',
    display_name: 'Ana',
    master_key_salt: 'salt',
    public_key: 'pub',
    has_recovery_key: hasRecoveryKey,
  }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/settings', component: SettingsView }],
  })
  await router.push('/settings')
  await router.isReady()
  const wrapper = mount(SettingsView, { global: { plugins: [pinia, router] } })
  await flushPromises()
  return wrapper
}

describe('SettingsView', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.get).mockImplementation((url: string) =>
      url === '/quota'
        ? Promise.resolve({
            data: {
              data: { used_bytes: 1024 * 1024 * 512, limit_bytes: 1024 * 1024 * 1024, percentage: 50 },
            },
          })
        : Promise.resolve({ data: { data: [] } }),
    )
  })

  it('shows storage usage from /quota', async () => {
    const wrapper = await mountView()

    expect(api.get).toHaveBeenCalledWith('/quota')
    expect(wrapper.find('[data-testid="settings-storage"]').text()).toContain('512.0 MB / 1.0 GB')
  })

  it('shows the app version from package.json', async () => {
    const wrapper = await mountView()

    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(wrapper.find('[data-testid="settings-version"]').text()).toBe(`Avapeek v${pkg.version}`)
  })

  it('nudges toward a recovery key only when the account has none', async () => {
    const without = await mountView(false)
    const nudge = without.find('[data-testid="recovery-key-nudge"]')
    expect(nudge.text()).toBe(
      "Set up a recovery key so a forgotten password doesn't lock you out of your photos",
    )
    expect(nudge.attributes('href')).toBe('/settings/security')

    expect((await mountView(true)).find('[data-testid="recovery-key-nudge"]').exists()).toBe(false)
    // An old cached session doesn't know yet: no nudge until it does.
    expect((await mountView(undefined)).find('[data-testid="recovery-key-nudge"]').exists()).toBe(
      false,
    )
  })
})
