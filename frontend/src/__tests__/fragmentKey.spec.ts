import { describe, it, expect, beforeEach } from 'vitest'
import {
  base64UrlToBytes,
  buildKeyFragment,
  bytesToBase64Url,
  exportKeyToBase64Url,
  forgetKeyFragment,
  importKeyFromBase64Url,
  parseKeyFragment,
  recallCreatedKey,
  recallKeyFragment,
  rememberKeyFragment,
  storeCreatedKey,
} from '@/utils/fragmentKey'
import { decryptInviteChildName } from '@/utils/childDetails'
import { encryptString } from '@/crypto/encrypt'
import { generateDEK } from '@/crypto/keychain'
import { inviteLinkFromToken } from '@/lib/util'

describe('base64url', () => {
  it('round-trips bytes without +, / or padding', () => {
    const bytes = new Uint8Array([251, 255, 254, 0, 1, 2, 250])
    const encoded = bytesToBase64Url(bytes)
    expect(encoded).not.toMatch(/[+/=]/)
    expect(Array.from(base64UrlToBytes(encoded))).toEqual(Array.from(bytes))
  })

  it('rejects characters outside the alphabet', () => {
    expect(() => base64UrlToBytes('ab+/')).toThrow('Invalid base64url')
  })
})

describe('key fragment', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
  })

  it('exports and imports a key through the fragment format', async () => {
    const key = await generateDEK()
    const fragment = buildKeyFragment(await exportKeyToBase64Url(key))
    expect(fragment).toMatch(/^#k=[A-Za-z0-9_-]{43}$/)

    const imported = await importKeyFromBase64Url(parseKeyFragment(fragment)!)
    const sealed = await encryptString('Wren', key)
    expect(await decryptInviteChildNameWith(imported!, sealed)).toBe('Wren')
  })

  it('parses only a well-formed #k= value', () => {
    expect(parseKeyFragment('#k=abc_-123')).toBe('abc_-123')
    expect(parseKeyFragment('#other=1&k=abc')).toBe('abc')
    expect(parseKeyFragment('')).toBeNull()
    expect(parseKeyFragment('#k=')).toBeNull()
    expect(parseKeyFragment('#k=bad value!')).toBeNull()
    expect(parseKeyFragment('#x=abc')).toBeNull()
  })

  it('refuses a key of the wrong length or garbage', async () => {
    expect(await importKeyFromBase64Url('abc')).toBeNull()
    expect(await importKeyFromBase64Url('!!!')).toBeNull()
  })

  it('remembers a key for the tab and forgets it', () => {
    rememberKeyFragment('tok', '#k=abc')
    expect(recallKeyFragment('tok')).toBe('abc')
    expect(recallKeyFragment('tok', '#k=fromhash')).toBe('fromhash')
    forgetKeyFragment('tok')
    expect(recallKeyFragment('tok')).toBeNull()
    rememberKeyFragment('tok', '#nothing')
    expect(recallKeyFragment('tok')).toBeNull()
  })

  it('keeps keys of created links so a copied link has its fragment again', () => {
    expect(inviteLinkFromToken('tok')).toBe(`${window.location.origin}/invite/tok`)
    storeCreatedKey('tok', 'abc')
    expect(recallCreatedKey('tok')).toBe('abc')
    expect(inviteLinkFromToken('tok')).toBe(`${window.location.origin}/invite/tok#k=abc`)
  })
})

describe('decryptInviteChildName', () => {
  beforeEach(() => sessionStorage.clear())

  it('opens the name with the fragment key and is null otherwise', async () => {
    const key = await generateDEK()
    const sealed = await encryptString('Wren', key)
    const hash = buildKeyFragment(await exportKeyToBase64Url(key))

    expect(await decryptInviteChildName('t', hash, sealed.encrypted, sealed.iv)).toBe('Wren')
    expect(await decryptInviteChildName('t', '', sealed.encrypted, sealed.iv)).toBeNull()
    expect(await decryptInviteChildName('t', '#k=AAAA', sealed.encrypted, sealed.iv)).toBeNull()
    expect(await decryptInviteChildName('t', hash, null, null)).toBeNull()

    const other = buildKeyFragment(await exportKeyToBase64Url(await generateDEK()))
    expect(await decryptInviteChildName('t', other, sealed.encrypted, sealed.iv)).toBeNull()
  })
})

async function decryptInviteChildNameWith(
  key: CryptoKey,
  sealed: { encrypted: string; iv: string },
): Promise<string> {
  const { decryptText } = await import('@/utils/childDetails')
  return decryptText(sealed.encrypted, sealed.iv, key)
}
