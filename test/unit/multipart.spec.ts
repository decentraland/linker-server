import type { IHttpServerComponent } from '@dcl/core-commons'
import { InvalidRequestError } from '@dcl/http-commons'
import {
  type FormDataContext,
  type InFlightBudget,
  createInFlightBudget,
  multipartParserWrapper
} from '../../src/util/multipart'

describe('when parsing a multipart request with multipartParserWrapper', () => {
  function buildContext(
    body: BodyInit,
    headers?: Record<string, string>
  ): IHttpServerComponent.DefaultContext<unknown> {
    const init = { method: 'POST', body, headers, duplex: 'half' } as RequestInit
    const request = new Request('http://localhost/content/entities', init)
    return { request } as unknown as IHttpServerComponent.DefaultContext<unknown>
  }

  describe('and the request is valid multipart form data', () => {
    let form: FormData

    beforeEach(() => {
      form = new FormData()
      form.append('entityId', 'bafkreiexample')
      form.append('bafkreifile', new Blob([Buffer.from('file contents')]), 'bafkreifile')
    })

    it('should pass the parsed fields and files to the wrapped handler and return its response', async () => {
      let received: FormDataContext<unknown> | undefined
      const handler = jest.fn(async (ctx: FormDataContext<unknown>) => {
        received = ctx
        return { status: 200 }
      })

      const response = await multipartParserWrapper(handler)(buildContext(form))

      expect(response).toEqual({ status: 200 })
      expect(handler).toHaveBeenCalledTimes(1)
      expect(received?.formData.fields.entityId.value).toBe('bafkreiexample')
      expect(received?.formData.files.bafkreifile.fieldname).toBe('bafkreifile')
      expect(received?.formData.files.bafkreifile.value.toString()).toBe('file contents')
    })
  })

  describe('and the request is not valid multipart data', () => {
    it('should reject without invoking the handler', async () => {
      const handler = jest.fn()
      const ctx = buildContext(JSON.stringify({ not: 'multipart' }), { 'content-type': 'application/json' })

      await expect(multipartParserWrapper(handler)(ctx)).rejects.toBeInstanceOf(InvalidRequestError)
      expect(handler).not.toHaveBeenCalled()
    })
  })

  describe('and the request has no body', () => {
    it('should reject without invoking the handler', async () => {
      const handler = jest.fn()
      const ctx = {
        request: new Request('http://localhost/content/entities', { method: 'GET' })
      } as unknown as IHttpServerComponent.DefaultContext<unknown>

      await expect(multipartParserWrapper(handler)(ctx)).rejects.toThrow('Missing multipart request body')
      expect(handler).not.toHaveBeenCalled()
    })
  })

  describe('and a file exceeds the configured size limit', () => {
    it('should reject without invoking the handler', async () => {
      const form = new FormData()
      form.append('bigfile', new Blob([Buffer.alloc(1024)]), 'bigfile')
      const handler = jest.fn()

      await expect(multipartParserWrapper(handler, { limits: { fileSize: 8 } })(buildContext(form))).rejects.toThrow(
        'exceeds the maximum allowed size'
      )
      expect(handler).not.toHaveBeenCalled()
    })
  })
  describe('and the files together exceed the configured total size', () => {
    let form: FormData
    let handler: jest.Mock

    beforeEach(() => {
      form = new FormData()
      form.append('first', new Blob([Buffer.alloc(6)]), 'first')
      form.append('second', new Blob([Buffer.alloc(6)]), 'second')
      handler = jest.fn()
    })

    it('should reject with a total size error', async () => {
      await expect(multipartParserWrapper(handler, { maxTotalFileSize: 10 })(buildContext(form))).rejects.toThrow(
        'The upload exceeds the maximum total size'
      )
    })

    it('should not invoke the handler', async () => {
      await multipartParserWrapper(handler, { maxTotalFileSize: 10 })(buildContext(form)).catch(() => undefined)
      expect(handler).not.toHaveBeenCalled()
    })
  })

  describe('and the files together fit the configured total size', () => {
    let form: FormData
    let handler: jest.Mock

    beforeEach(() => {
      form = new FormData()
      form.append('first', new Blob([Buffer.alloc(5)]), 'first')
      form.append('second', new Blob([Buffer.alloc(5)]), 'second')
      handler = jest.fn().mockResolvedValueOnce({ status: 200 })
    })

    it('should invoke the handler with every file', async () => {
      await multipartParserWrapper(handler, { maxTotalFileSize: 10 })(buildContext(form))
      expect(Object.keys(handler.mock.calls[0][0].formData.files)).toEqual(['first', 'second'])
    })
  })
  describe('and the total size cap is crossed early in a long body', () => {
    let handler: jest.Mock
    let pulls: number
    let totalChunks: number
    let error: unknown

    beforeEach(async () => {
      const form = new FormData()
      form.append('big', new Blob([Buffer.alloc(256 * 1024)]), 'big')
      const encoded = new Request('http://localhost', { method: 'POST', body: form })
      const contentType = encoded.headers.get('content-type') ?? ''
      const bytes = new Uint8Array(await encoded.arrayBuffer())
      const chunkSize = 1024
      totalChunks = Math.ceil(bytes.length / chunkSize)
      pulls = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls === totalChunks) return controller.close()
          controller.enqueue(bytes.slice(pulls * chunkSize, (pulls + 1) * chunkSize))
          pulls++
        }
      })
      handler = jest.fn()
      error = await multipartParserWrapper(handler, { maxTotalFileSize: 2048 })(
        buildContext(body, { 'content-type': contentType })
      ).catch((e: unknown) => e)
    })

    it('should reject with a total size error', () => {
      expect(error).toMatchObject({ message: 'The upload exceeds the maximum total size' })
    })

    it('should stop reading the body instead of draining it', () => {
      expect(pulls).toBeLessThan(totalChunks / 2)
    })
  })

  describe('and the request declares more bytes than the in-flight budget has free', () => {
    let handler: jest.Mock
    let response: unknown

    beforeEach(async () => {
      const form = new FormData()
      form.append('file', new Blob([Buffer.alloc(64)]), 'file')
      handler = jest.fn()
      response = await multipartParserWrapper(handler, { inFlightBudget: createInFlightBudget(16) })(
        buildContext(form, { 'content-length': '1000' })
      )
    })

    it('should respond with a 503 and a Retry-After header', () => {
      expect(response).toEqual({
        status: 503,
        headers: { 'Retry-After': '10' },
        body: { error: 'Service unavailable', message: 'Too many uploads in progress, retry later' }
      })
    })

    it('should not invoke the handler', () => {
      expect(handler).not.toHaveBeenCalled()
    })
  })

  describe('and the files outgrow the in-flight budget while they are read', () => {
    let handler: jest.Mock
    let budget: InFlightBudget
    let response: unknown

    beforeEach(async () => {
      const form = new FormData()
      form.append('file', new Blob([Buffer.alloc(64)]), 'file')
      handler = jest.fn()
      budget = createInFlightBudget(16)
      response = await multipartParserWrapper(handler, { inFlightBudget: budget })(buildContext(form))
    })

    it('should respond with a 503', () => {
      expect(response).toMatchObject({ status: 503 })
    })

    it('should release what it reserved', () => {
      expect(budget.available()).toBe(16)
    })
  })

  describe('and the files fit the in-flight budget', () => {
    let handler: jest.Mock
    let budget: InFlightBudget

    beforeEach(async () => {
      const form = new FormData()
      form.append('file', new Blob([Buffer.alloc(64)]), 'file')
      handler = jest.fn().mockResolvedValueOnce({ status: 200 })
      budget = createInFlightBudget(128)
      await multipartParserWrapper(handler, { inFlightBudget: budget })(buildContext(form))
    })

    it('should invoke the handler', () => {
      expect(handler).toHaveBeenCalledTimes(1)
    })

    it('should release the budget once the request is handled', () => {
      expect(budget.available()).toBe(128)
    })
  })
})
