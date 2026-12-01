import { createContentClient } from 'dcl-catalyst-client'
import type { IConfigComponent, ILoggerComponent } from '@well-known-components/interfaces'
import type { IFetchComponent } from '@dcl/core-commons'
import { Authenticator } from '@dcl/crypto'
import { AuthLinkType } from '@dcl/schemas'
import type { AuthChain } from '@dcl/schemas'
import { createLinkerComponent } from '../../src/logic/linker'
import { createConfigMockedComponent } from '../mocks/config-component-mock'
import { createFetcherMockedComponent } from '../mocks/fetcher-component-mock'
import { createLogsMockedComponent } from '../mocks/logger-component-mock'
import type { ISecretsComponent } from '../../src/adapters/secrets'
import type { ILinkerComponent, UploadFiles, UploadResult } from '../../src/logic/linker'

jest.mock('@dcl/crypto', () => ({
  Authenticator: {
    validateSignature: jest.fn(),
    ownerAddress: jest.fn(),
    createSimpleAuthChain: jest.fn()
  }
}))

jest.mock('dcl-catalyst-client', () => ({
  createContentClient: jest.fn()
}))

const TEST_PRIVATE_KEY = '0x0123456789012345678901234567890123456789012345678901234567890123'
const TEST_SECRET_ID = 'test-linker-secret'
const TEST_CATALYST_DOMAIN = 'peer.decentraland.org'

describe('when using the linker component', () => {
  let mockConfig: jest.Mocked<IConfigComponent>
  let mockLogs: jest.Mocked<ILoggerComponent>
  let mockSecrets: jest.Mocked<ISecretsComponent>
  let mockFetcher: jest.Mocked<IFetchComponent>
  let deployMock: jest.Mock
  let component: ILinkerComponent

  beforeEach(() => {
    mockConfig = createConfigMockedComponent()
    mockLogs = createLogsMockedComponent()
    mockSecrets = { getSecret: jest.fn() }
    mockFetcher = createFetcherMockedComponent()
    deployMock = jest.fn()
    ;(createContentClient as jest.Mock).mockReturnValue({ deploy: deployMock })
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('when validating an auth chain', () => {
    beforeEach(async () => {
      mockConfig.requireString.mockResolvedValueOnce(TEST_CATALYST_DOMAIN)
      mockConfig.requireString.mockResolvedValueOnce(TEST_SECRET_ID)
      component = await createLinkerComponent({
        config: mockConfig,
        logs: mockLogs,
        secrets: mockSecrets,
        fetcher: mockFetcher
      })
    })

    describe('and the auth chain has no ECDSA_SIGNED_ENTITY', () => {
      it('should return ok false with no signature error', async () => {
        const authChain: AuthChain = [{ type: AuthLinkType.SIGNER, payload: '0x123', signature: '' }]
        const result = await component.validateAuthChain(authChain)
        expect(result.ok).toBe(false)
        expect(result.error).toBe('No signature')
        expect(result.signerAddress).toBe('')
      })
    })

    describe('and the auth chain has ECDSA_SIGNED_ENTITY without signature', () => {
      it('should return ok false with no signature error', async () => {
        const authChain: AuthChain = [
          { type: AuthLinkType.ECDSA_PERSONAL_SIGNED_ENTITY, payload: 'entity-id', signature: '' }
        ]
        const result = await component.validateAuthChain(authChain)
        expect(result.ok).toBe(false)
        expect(result.error).toBe('No signature')
      })
    })

    describe('and the signature validation fails', () => {
      beforeEach(() => {
        ;(Authenticator.validateSignature as jest.Mock).mockResolvedValueOnce({ ok: false })
      })

      it('should return ok false with invalid signature error', async () => {
        const authChain: AuthChain = [
          { type: AuthLinkType.ECDSA_PERSONAL_SIGNED_ENTITY, payload: 'entity-id', signature: 'invalid-sig' }
        ]
        const result = await component.validateAuthChain(authChain)
        expect(result.ok).toBe(false)
        expect(result.error).toBe('Invalid signature')
      })
    })

    describe('and the signature validation succeeds', () => {
      beforeEach(() => {
        ;(Authenticator.validateSignature as jest.Mock).mockResolvedValueOnce({ ok: true })
        ;(Authenticator.ownerAddress as jest.Mock).mockReturnValueOnce('0xSignerAddress')
      })

      it('should return ok true with signer address', async () => {
        const authChain: AuthChain = [
          { type: AuthLinkType.ECDSA_PERSONAL_SIGNED_ENTITY, payload: 'entity-id', signature: 'valid-sig' }
        ]
        const result = await component.validateAuthChain(authChain)
        expect(result.ok).toBe(true)
        expect(result.signerAddress).toBe('0xSignerAddress')
        expect(result.signedEntityId).toBe('entity-id')
        expect(result.error).toBeUndefined()
      })
    })
  })

  describe('when uploading to the Catalyst', () => {
    let entityId: string
    let files: UploadFiles

    beforeEach(async () => {
      mockConfig.requireString.mockResolvedValueOnce(TEST_CATALYST_DOMAIN)
      mockConfig.requireString.mockResolvedValueOnce(TEST_SECRET_ID)
      mockSecrets.getSecret.mockResolvedValue(JSON.stringify({ private_key: TEST_PRIVATE_KEY }))
      ;(Authenticator.createSimpleAuthChain as jest.Mock).mockReturnValue([
        { type: AuthLinkType.SIGNER, payload: '0xWalletAddress', signature: '' }
      ])

      component = await createLinkerComponent({
        config: mockConfig,
        logs: mockLogs,
        secrets: mockSecrets,
        fetcher: mockFetcher
      })

      entityId = 'bafkreiexample'
      files = { [entityId]: { fieldname: entityId, value: Buffer.from('entity content') } }
    })

    describe('and the upload succeeds', () => {
      let catalystResponse: object

      beforeEach(() => {
        catalystResponse = { createdAt: Date.now() }
        deployMock.mockResolvedValueOnce({
          ok: true,
          text: jest.fn().mockResolvedValue(JSON.stringify(catalystResponse))
        })
      })

      it('should return success true with the catalyst response', async () => {
        const result = await component.uploadToCatalyst(entityId, files)
        expect(result.success).toBe(true)
        expect(result.response).toEqual(catalystResponse)
      })

      it('should create the content client against the catalyst content url with the app fetcher', async () => {
        await component.uploadToCatalyst(entityId, files)
        expect(createContentClient).toHaveBeenCalledWith({
          url: `https://${TEST_CATALYST_DOMAIN}/content`,
          fetcher: mockFetcher
        })
      })

      it('should deploy with the entity files and the custom upload headers/timeout', async () => {
        await component.uploadToCatalyst(entityId, files)
        expect(deployMock).toHaveBeenCalledWith(
          expect.objectContaining({ entityId, files: expect.any(Map) }),
          expect.objectContaining({
            headers: {
              'x-upload-origin': 'dcl_linker',
              'X-Extend-CF-Timeout': '600'
            },
            timeout: 10 * 60 * 1000
          })
        )
      })

      it('should get the secret with the configured secret ID', async () => {
        await component.uploadToCatalyst(entityId, files)
        expect(mockSecrets.getSecret).toHaveBeenCalledWith(TEST_SECRET_ID)
      })
    })

    describe('and the upload succeeds with an empty response body', () => {
      beforeEach(() => {
        deployMock.mockResolvedValueOnce({ ok: true, text: jest.fn().mockResolvedValue('') })
      })

      it('should still report success rather than failing on the empty body', async () => {
        const result = await component.uploadToCatalyst(entityId, files)
        expect(result.success).toBe(true)
      })
    })

    describe('and the upload fails with a catalyst error response', () => {
      beforeEach(() => {
        deployMock.mockResolvedValueOnce({
          ok: false,
          status: 400,
          text: jest
            .fn()
            .mockResolvedValue('{"statusCode":400,"error":"Bad Request","message":"Entity already exists"}')
        })
      })

      it('should return success false with the error message and status', async () => {
        const result = await component.uploadToCatalyst(entityId, files)
        expect(result.success).toBe(false)
        expect(result.status).toBe(400)
        expect(result.error).toBeDefined()
      })
    })

    describe('and the catalyst rejects the upload with a Retry-After header', () => {
      beforeEach(() => {
        deployMock.mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: new Headers({ 'retry-after': '30' }),
          text: jest.fn().mockResolvedValue('{"errors":["Too many uploads"]}')
        })
      })

      it('should return the status, the catalyst message and the Retry-After value', async () => {
        const result = await component.uploadToCatalyst(entityId, files)
        expect(result).toEqual({ success: false, status: 429, error: 'Too many uploads', retryAfter: '30' })
      })
    })

    describe('and the upload is a partial deployment batch', () => {
      let contentHash: string

      beforeEach(() => {
        contentHash = 'bafkreicontent'
        files[contentHash] = { fieldname: contentHash, value: Buffer.from('content') }
      })

      describe('and the catalyst stages the batch', () => {
        let result: UploadResult

        beforeEach(async () => {
          mockFetcher.fetch.mockResolvedValueOnce(
            new Response(JSON.stringify({ missing: ['bafkreimissing'] }), { status: 202 })
          )
          result = await component.uploadToCatalyst(entityId, files, { partial: true })
        })

        it('should return success with the 202 status and the missing hashes', () => {
          expect(result).toEqual({ success: true, status: 202, response: { missing: ['bafkreimissing'] } })
        })

        it('should post the batch to the catalyst partial entities endpoint with the upload headers', () => {
          expect(mockFetcher.fetch).toHaveBeenCalledWith(
            `https://${TEST_CATALYST_DOMAIN}/content/entities?partial=true`,
            expect.objectContaining({
              method: 'POST',
              headers: { 'x-upload-origin': 'dcl_linker', 'X-Extend-CF-Timeout': '600' },
              timeout: 10 * 60 * 1000
            })
          )
        })

        it('should send the entity id, the partial flag, the server auth chain and every file of the batch', async () => {
          const form = mockFetcher.fetch.mock.calls[0][1]?.body as FormData
          expect({
            entityId: form.get('entityId'),
            partial: form.get('partial'),
            signer: form.get('authChain[0][payload]'),
            entityFile: await (form.get(entityId) as Blob).text(),
            contentFile: await (form.get(contentHash) as Blob).text()
          }).toEqual({
            entityId,
            partial: 'true',
            signer: '0xWalletAddress',
            entityFile: 'entity content',
            contentFile: 'content'
          })
        })

        it('should not deploy through the content client', () => {
          expect(deployMock).not.toHaveBeenCalled()
        })
      })

      describe('and the catalyst publishes the deployment', () => {
        let result: UploadResult

        beforeEach(async () => {
          mockFetcher.fetch.mockResolvedValueOnce(
            new Response(JSON.stringify({ creationTimestamp: 1700000000000 }), { status: 200 })
          )
          result = await component.uploadToCatalyst(entityId, files, { partial: true })
        })

        it('should return success with the 200 status and the creation timestamp', () => {
          expect(result).toEqual({ success: true, status: 200, response: { creationTimestamp: 1700000000000 } })
        })
      })
      describe('and the catalyst rejects the batch with a Retry-After header', () => {
        let result: UploadResult

        beforeEach(async () => {
          mockFetcher.fetch.mockResolvedValueOnce(
            new Response('{"errors":["slow down"]}', { status: 429, headers: { 'retry-after': '7' } })
          )
          result = await component.uploadToCatalyst(entityId, files, { partial: true })
        })

        it('should return the status, the catalyst message and the Retry-After value', () => {
          expect(result).toEqual({ success: false, status: 429, error: 'slow down', retryAfter: '7' })
        })
      })

      describe('and the request to the catalyst fails', () => {
        let result: UploadResult

        beforeEach(async () => {
          mockFetcher.fetch.mockRejectedValueOnce(new Error('socket hang up'))
          result = await component.uploadToCatalyst(entityId, files, { partial: true })
        })

        it('should return success false with the network error', () => {
          expect(result).toEqual({ success: false, error: 'socket hang up' })
        })
      })
    })

    describe('and the secret retrieval fails', () => {
      beforeEach(() => {
        mockSecrets.getSecret.mockRejectedValueOnce(new Error('Secret not found'))
      })

      it('should return success false with the error', async () => {
        const result = await component.uploadToCatalyst(entityId, files)
        expect(result.success).toBe(false)
        expect(result.error).toBe('Secret not found')
      })
    })
  })

  describe('when reading a staged entity file from the Catalyst', () => {
    let stagedEntityId: string

    beforeEach(async () => {
      stagedEntityId = 'bafkreigdfc4cwbn3ckoxfdsvy7tskh5gizspwbqwr5qkl7w2rf6glvjaoq'
      mockConfig.requireString.mockResolvedValueOnce(TEST_CATALYST_DOMAIN)
      mockConfig.requireString.mockResolvedValueOnce(TEST_SECRET_ID)
      component = await createLinkerComponent({
        config: mockConfig,
        logs: mockLogs,
        secrets: mockSecrets,
        fetcher: mockFetcher
      })
    })

    describe('and the catalyst has the file', () => {
      let result: Uint8Array | undefined

      beforeEach(async () => {
        mockFetcher.fetch.mockResolvedValueOnce(new Response('{"pointers":["0,0"]}', { status: 200 }))
        result = await component.getStagedEntityFile(stagedEntityId)
      })

      it('should return the file contents', () => {
        expect(Buffer.from(result ?? []).toString()).toBe('{"pointers":["0,0"]}')
      })

      it('should read it from the catalyst contents endpoint with a timeout', () => {
        expect(mockFetcher.fetch).toHaveBeenCalledWith(
          `https://${TEST_CATALYST_DOMAIN}/content/contents/${stagedEntityId}`,
          { timeout: 30 * 1000 }
        )
      })
    })

    describe('and the entity id is not a content hash', () => {
      it('should reject without requesting the catalyst', async () => {
        await expect(component.getStagedEntityFile('../../status')).rejects.toThrow(
          'The entity id is not a valid content hash'
        )
      })
    })

    describe('and the catalyst does not have the file', () => {
      let result: Uint8Array | undefined

      beforeEach(async () => {
        mockFetcher.fetch.mockResolvedValueOnce(new Response('Not found', { status: 404 }))
        result = await component.getStagedEntityFile(stagedEntityId)
      })

      it('should return undefined', () => {
        expect(result).toBeUndefined()
      })
    })

    describe('and the file declares a size above the entity file cap', () => {
      let response: Response

      beforeEach(() => {
        response = new Response('x', { status: 200, headers: { 'content-length': String(10 * 1024 * 1024 + 1) } })
        mockFetcher.fetch.mockResolvedValueOnce(response)
      })

      it('should reject the entity id as not naming an entity file', async () => {
        await expect(component.getStagedEntityFile(stagedEntityId)).rejects.toThrow(
          'The entity id does not name an entity file'
        )
      })
    })

    describe('and the file streams past the entity file cap', () => {
      beforeEach(() => {
        const chunk = new Uint8Array(1024 * 1024)
        let sent = 0
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            sent++
            controller.enqueue(chunk)
            if (sent > 20) controller.close()
          }
        })
        mockFetcher.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))
      })

      it('should stop reading and reject the entity id as not naming an entity file', async () => {
        await expect(component.getStagedEntityFile(stagedEntityId)).rejects.toThrow(
          'The entity id does not name an entity file'
        )
      })
    })

    describe('and the catalyst fails with a Retry-After header', () => {
      beforeEach(() => {
        mockFetcher.fetch.mockResolvedValueOnce(new Response('boom', { status: 503, headers: { 'retry-after': '15' } }))
      })

      it('should throw an error carrying the catalyst status and Retry-After without the raw body in its message', async () => {
        await expect(component.getStagedEntityFile(stagedEntityId)).rejects.toMatchObject({
          status: 503,
          retryAfter: '15',
          message: 'The Catalyst could not serve the staged entity file (status 503)'
        })
      })
    })
  })
})
