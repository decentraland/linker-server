import http from 'http'
import { createContentClient } from 'dcl-catalyst-client'
import type { IConfigComponent, ILoggerComponent } from '@well-known-components/interfaces'
import type { IFetchComponent } from '@dcl/core-commons'
import { Authenticator } from '@dcl/crypto'
import { createFetchComponent } from '@dcl/fetch-component'
import { AuthLinkType } from '@dcl/schemas'
import type { AuthChain } from '@dcl/schemas'
import { EntityFileTooLargeError, InvalidEntityIdError, createLinkerComponent } from '../../src/logic/linker'
import { createConfigMockedComponent } from '../mocks/config-component-mock'
import { createFetcherMockedComponent } from '../mocks/fetcher-component-mock'
import { createLogsMockedComponent } from '../mocks/logger-component-mock'
import type { ISecretsComponent } from '../../src/adapters/secrets'
import type { ILinkerComponent, UploadFiles, UploadResult } from '../../src/logic/linker'
import type { AddressInfo, Socket } from 'net'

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
        deployMock.mockResolvedValueOnce(new Response(JSON.stringify(catalystResponse), { status: 200 }))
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

      it('should deploy with the entity files, the custom upload headers and an abort controller for the deadline', async () => {
        await component.uploadToCatalyst(entityId, files)
        expect(deployMock).toHaveBeenCalledWith(expect.objectContaining({ entityId, files: expect.any(Map) }), {
          headers: { 'x-upload-origin': 'dcl_linker', 'X-Extend-CF-Timeout': '600' },
          abortController: expect.any(AbortController)
        })
      })

      it('should get the secret with the configured secret ID', async () => {
        await component.uploadToCatalyst(entityId, files)
        expect(mockSecrets.getSecret).toHaveBeenCalledWith(TEST_SECRET_ID)
      })
    })

    describe('and the upload succeeds with an empty response body', () => {
      beforeEach(() => {
        deployMock.mockResolvedValueOnce(new Response(null, { status: 200 }))
      })

      it('should still report success rather than failing on the empty body', async () => {
        const result = await component.uploadToCatalyst(entityId, files)
        expect(result.success).toBe(true)
      })
    })

    describe('and the upload fails with a catalyst error response', () => {
      beforeEach(() => {
        deployMock.mockResolvedValueOnce(
          new Response('{"statusCode":400,"error":"Bad Request","message":"Entity already exists"}', { status: 400 })
        )
      })

      it('should return success false with the catalyst message and status', async () => {
        const result = await component.uploadToCatalyst(entityId, files)
        expect(result).toEqual({ success: false, status: 400, error: 'Entity already exists' })
      })
    })

    describe('and the catalyst error body only has an error field', () => {
      beforeEach(() => {
        deployMock.mockResolvedValueOnce(new Response('{"error":"Payload too large"}', { status: 413 }))
      })

      it('should use the error field as the message', async () => {
        const result = await component.uploadToCatalyst(entityId, files)
        expect(result).toEqual({ success: false, status: 413, error: 'Payload too large' })
      })
    })

    describe('and the catalyst error body is very large', () => {
      beforeEach(() => {
        deployMock.mockResolvedValueOnce(new Response('x'.repeat(1024 * 1024), { status: 502 }))
      })

      it('should only keep the first 64 KiB of it', async () => {
        const result = await component.uploadToCatalyst(entityId, files)
        expect(result.error?.length).toBe(64 * 1024)
      })
    })

    describe('and the catalyst stalls while sending the response body', () => {
      let resultPromise: Promise<UploadResult>

      beforeEach(async () => {
        jest.useFakeTimers()
        deployMock.mockImplementationOnce(async (_data: unknown, options: { abortController: AbortController }) => {
          const body = new ReadableStream({
            start(controller) {
              options.abortController.signal.addEventListener('abort', () => controller.error(new Error('aborted')))
            }
          })
          return new Response(body, { status: 200 })
        })
        resultPromise = component.uploadToCatalyst(entityId, files)
        await jest.advanceTimersByTimeAsync(10 * 60 * 1000)
      })

      afterEach(() => {
        jest.useRealTimers()
      })

      it('should give up at the upload deadline with a 504', async () => {
        expect(await resultPromise).toEqual({
          success: false,
          status: 504,
          error: 'The Catalyst timed out uploading the deployment'
        })
      })
    })

    describe('and the catalyst rejects the upload with a Retry-After header', () => {
      beforeEach(() => {
        deployMock.mockResolvedValueOnce(
          new Response('{"errors":["Too many uploads"]}', { status: 429, headers: { 'retry-after': '30' } })
        )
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
              abortController: expect.any(AbortController)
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
      describe('and the catalyst stages the batch with thousands of hashes still missing', () => {
        let result: UploadResult
        let missing: string[]

        beforeEach(async () => {
          missing = Array.from({ length: 5000 }, (_, i) => `bafkreimissing${String(i).padStart(45, '0')}`)
          mockFetcher.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ missing }), { status: 202 }))
          result = await component.uploadToCatalyst(entityId, files, { partial: true })
        })

        it('should return the whole missing list', () => {
          expect(result).toEqual({ success: true, status: 202, response: { missing } })
        })
      })

      describe('and the catalyst success body is larger than any valid response', () => {
        let result: UploadResult

        beforeEach(async () => {
          mockFetcher.fetch.mockResolvedValueOnce(new Response('x'.repeat(10 * 1024 * 1024 + 1), { status: 202 }))
          result = await component.uploadToCatalyst(entityId, files, { partial: true })
        })

        it('should return a 502 instead of a truncated body', () => {
          expect(result).toEqual({
            success: false,
            status: 502,
            error: `The Catalyst response is larger than ${10 * 1024 * 1024} bytes`
          })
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

        it('should return a 502 naming the network error', () => {
          expect(result).toEqual({
            success: false,
            status: 502,
            error: 'Could not reach the Catalyst uploading a partial deployment batch: socket hang up'
          })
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

      it('should read it from the catalyst contents endpoint with an abort controller for the deadline', () => {
        expect(mockFetcher.fetch).toHaveBeenCalledWith(
          `https://${TEST_CATALYST_DOMAIN}/content/contents/${stagedEntityId}`,
          { abortController: expect.any(AbortController) }
        )
      })
    })

    describe('and the entity id is not a content hash', () => {
      let error: unknown

      beforeEach(async () => {
        error = await component.getStagedEntityFile('../../status').catch((e: unknown) => e)
      })

      it('should reject with an invalid entity id error', () => {
        expect(error).toBeInstanceOf(InvalidEntityIdError)
      })

      it('should not request the catalyst', () => {
        expect(mockFetcher.fetch).not.toHaveBeenCalled()
      })
    })

    describe('and the catalyst does not have the file', () => {
      let result: Uint8Array | undefined
      let cancel: jest.Mock

      beforeEach(async () => {
        cancel = jest.fn()
        mockFetcher.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 404 }))
        result = await component.getStagedEntityFile(stagedEntityId)
      })

      it('should return undefined', () => {
        expect(result).toBeUndefined()
      })

      it('should cancel the response body', () => {
        expect(cancel).toHaveBeenCalled()
      })
    })

    describe('and the file declares a size above the entity file cap', () => {
      let error: unknown
      let cancel: jest.Mock

      beforeEach(async () => {
        cancel = jest.fn()
        mockFetcher.fetch.mockResolvedValueOnce(
          new Response(new ReadableStream({ cancel }), {
            status: 200,
            headers: { 'content-length': String(10 * 1024 * 1024 + 1) }
          })
        )
        error = await component.getStagedEntityFile(stagedEntityId).catch((e: unknown) => e)
      })

      it('should reject with an entity file too large error', () => {
        expect(error).toBeInstanceOf(EntityFileTooLargeError)
      })

      it('should cancel the response body without reading it', () => {
        expect(cancel).toHaveBeenCalled()
      })
    })

    describe('and the file streams past the entity file cap', () => {
      let error: unknown
      let pulls: number

      beforeEach(async () => {
        pulls = 0
        const chunk = new Uint8Array(1024 * 1024)
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls++
            controller.enqueue(chunk)
          }
        })
        mockFetcher.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))
        error = await component.getStagedEntityFile(stagedEntityId).catch((e: unknown) => e)
      })

      it('should reject with an entity file too large error', () => {
        expect(error).toBeInstanceOf(EntityFileTooLargeError)
      })

      it('should stop reading right after the cap', () => {
        expect(pulls).toBeLessThanOrEqual(13)
      })
    })

    describe('and the body fails partway', () => {
      let error: unknown

      beforeEach(async () => {
        let pulled = false
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled) {
              controller.error(new Error('connection reset'))
              return
            }
            pulled = true
            controller.enqueue(new Uint8Array(8))
          }
        })
        mockFetcher.fetch.mockResolvedValueOnce(new Response(body, { status: 200 }))
        error = await component.getStagedEntityFile(stagedEntityId).catch((e: unknown) => e)
      })

      it('should reject with a 502 naming the failure', () => {
        expect(error).toMatchObject({
          status: 502,
          message: 'Could not reach the Catalyst reading the staged entity file: connection reset'
        })
      })
    })

    describe('and the catalyst stalls while sending the body', () => {
      let errorPromise: Promise<unknown>

      beforeEach(async () => {
        jest.useFakeTimers()
        mockFetcher.fetch.mockImplementationOnce(async (_url, init) => {
          const body = new ReadableStream({
            start(controller) {
              init?.abortController?.signal.addEventListener('abort', () => controller.error(new Error('aborted')))
            }
          })
          return new Response(body, { status: 200 })
        })
        errorPromise = component.getStagedEntityFile(stagedEntityId).catch((e: unknown) => e)
        await jest.advanceTimersByTimeAsync(30 * 1000)
      })

      afterEach(() => {
        jest.useRealTimers()
      })

      it('should give up at the deadline with a 504', async () => {
        expect(await errorPromise).toMatchObject({
          status: 504,
          message: 'The Catalyst timed out reading the staged entity file'
        })
      })
    })

    describe('and the catalyst fails with a Retry-After header', () => {
      let error: unknown
      let cancel: jest.Mock

      beforeEach(async () => {
        cancel = jest.fn()
        mockFetcher.fetch.mockResolvedValueOnce(
          new Response(new ReadableStream({ cancel }), { status: 503, headers: { 'retry-after': '15' } })
        )
        error = await component.getStagedEntityFile(stagedEntityId).catch((e: unknown) => e)
      })

      it('should reject with the catalyst status and Retry-After and no raw body', () => {
        expect(error).toMatchObject({
          status: 503,
          retryAfter: '15',
          rawResponse: undefined,
          message: 'The Catalyst could not serve the staged entity file (status 503)'
        })
      })

      it('should cancel the response body instead of reading it', () => {
        expect(cancel).toHaveBeenCalled()
      })
    })
  })
  describe('when the catalyst stalls after sending the response headers', () => {
    let server: http.Server
    let sockets: Set<Socket>
    let stalledPaths: string[]

    beforeEach(async () => {
      sockets = new Set()
      stalledPaths = []
      server = http.createServer((req, res) => {
        stalledPaths.push(req.url ?? '')
        req.resume()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{')
      })
      server.on('connection', (socket) => sockets.add(socket))
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      const realFetcher = createFetchComponent()
      mockFetcher.fetch.mockImplementation((url, init) =>
        realFetcher.fetch(String(url).replace(`https://${TEST_CATALYST_DOMAIN}`, `http://127.0.0.1:${port}`), init)
      )
      mockConfig.requireString.mockResolvedValueOnce(TEST_CATALYST_DOMAIN)
      mockConfig.requireString.mockResolvedValueOnce(TEST_SECRET_ID)
      mockConfig.getNumber.mockResolvedValue(100)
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
    })

    afterEach(async () => {
      sockets.forEach((socket) => socket.destroy())
      await new Promise((resolve) => server.close(resolve))
    })

    describe('and the linker reads a staged entity file', () => {
      let error: unknown

      beforeEach(async () => {
        error = await component
          .getStagedEntityFile('bafkreigdfc4cwbn3ckoxfdsvy7tskh5gizspwbqwr5qkl7w2rf6glvjaoq')
          .catch((e: unknown) => e)
      })

      it('should give up at the configured deadline with a 504', () => {
        expect(error).toMatchObject({ status: 504, message: 'The Catalyst timed out reading the staged entity file' })
      })
    })

    describe('and the linker forwards a partial deployment batch', () => {
      let result: UploadResult

      beforeEach(async () => {
        result = await component.uploadToCatalyst(
          'bafkreiexample',
          { bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from('entity content') } },
          { partial: true }
        )
      })

      it('should give up at the configured deadline with a 504', () => {
        expect(result).toEqual({
          success: false,
          status: 504,
          error: 'The Catalyst timed out uploading a partial deployment batch'
        })
      })
    })
  })
})
