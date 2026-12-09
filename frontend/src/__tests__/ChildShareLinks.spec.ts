import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'

const service = vi.hoisted(() => ({
  listShareLinks: vi.fn<(childId: number) => Promise<unknown[]>>(),
  revokeShareLink: vi.fn<(id: number) => Promise<void>>(),
}))
vi.mock('@/services/shareLinks', () => service)
vi.mock('vue-sonner', () => ({ toast: { success: vi.fn<() => void>(), error: vi.fn<() => void>() } }))

import ChildShareLinks from '@/components/share/ChildShareLinks.vue'

const link = {
  id: 5,
  label: 'For grandma',
  photo_count: 3,
  view_count: 0,
  expires_at: null,
  created_at: '2026-12-01T00:00:00Z',
  created_by: { id: 1, display_name: 'Ana' },
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('confirm', () => true)
})

describe('ChildShareLinks', () => {
  it('loads links only on request, then revokes one', async () => {
    service.listShareLinks.mockResolvedValue([link])
    service.revokeShareLink.mockResolvedValue()
    const wrapper = mount(ChildShareLinks, { props: { childId: 4 } })
    await flushPromises()
    expect(service.listShareLinks).not.toHaveBeenCalled()

    await wrapper.find('[data-test="share-links-show"]').trigger('click')
    await flushPromises()
    expect(service.listShareLinks).toHaveBeenCalledWith(4)
    const row = wrapper.find('[data-test="share-link-row"]')
    expect(row.text()).toContain('For grandma')
    expect(row.text()).toContain('3 photos')
    expect(row.text()).toContain('by Ana')

    await wrapper.find('[data-test="share-link-revoke"]').trigger('click')
    await flushPromises()
    expect(service.revokeShareLink).toHaveBeenCalledWith(5)
    expect(wrapper.find('[data-test="share-link-row"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="share-links-empty"]').exists()).toBe(true)
  })
})
