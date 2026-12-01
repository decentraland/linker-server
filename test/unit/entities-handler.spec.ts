import type { ILoggerComponent, IMetricsComponent } from '@well-known-components/interfaces'
import type { IHttpServerComponent } from '@dcl/core-commons'
import { hashV0, hashV1 } from '@dcl/hashing'
import { entitiesHandler } from '../../src/controllers/handlers/entities-handler'
import { EntityFileTooLargeError } from '../../src/logic/linker'
import { CatalystHttpError } from '../../src/util/CatalystHttpError'
import { createAuthorizationsMockedComponent } from '../mocks/authorizations-component-mock'
import { createLinkerMockedComponent } from '../mocks/linker-component-mock'
import { createLogsMockedComponent } from '../mocks/logger-component-mock'
import { createMetricsMockedComponent } from '../mocks/metrics-component-mock'
import type { IAuthorizationsComponent } from '../../src/logic/authorizations'
import type { ILinkerComponent } from '../../src/logic/linker'
import type { metricDeclarations } from '../../src/metrics'

type MetricsKeys = keyof typeof metricDeclarations
type Fields = Record<string, { fieldname: string; value: string }>
type Files = Record<string, { fieldname: string; value: Buffer }>

/**
 * Helper to create auth chain fields in the multipart format
 */
function createAuthChainFields(authChain: Array<{ type: string; payload: string; signature?: string }>): Fields {
  const fields: Fields = {}
  authChain.forEach((link, index) => {
    fields[`authChain[${index}][type]`] = { fieldname: `authChain[${index}][type]`, value: link.type }
    fields[`authChain[${index}][payload]`] = { fieldname: `authChain[${index}][payload]`, value: link.payload }
    fields[`authChain[${index}][signature]`] = {
      fieldname: `authChain[${index}][signature]`,
      value: link.signature ?? ''
    }
  })
  return fields
}

/**
 * Helper to build the fields of a request for an entity id, signed by the authorized address
 */
function createEntityFields(entityId: string, extra: Fields = {}): Fields {
  return {
    ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
    entityId: { fieldname: 'entityId', value: entityId },
    ...extra
  }
}

const PARTIAL_FIELD = { partial: { fieldname: 'partial', value: 'true' } }

describe('when calling the entities handler', () => {
  let mockLogs: jest.Mocked<ILoggerComponent>
  let mockMetrics: jest.Mocked<IMetricsComponent<MetricsKeys>>
  let mockAuthorizations: jest.Mocked<IAuthorizationsComponent>
  let mockLinker: jest.Mocked<ILinkerComponent>
  let result: IHttpServerComponent.IResponse

  function callHandler(
    fields: Fields,
    files: Files,
    url: URL = new URL('http://linker/content/entities')
  ): Promise<IHttpServerComponent.IResponse> {
    return entitiesHandler({
      url,
      formData: { fields, files },
      components: {
        logs: mockLogs,
        metrics: mockMetrics,
        authorizations: mockAuthorizations,
        linker: mockLinker
      }
    } as never)
  }

  beforeEach(() => {
    mockLogs = createLogsMockedComponent()
    mockMetrics = createMetricsMockedComponent()
    mockAuthorizations = createAuthorizationsMockedComponent()
    mockLinker = createLinkerMockedComponent()
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('and no auth chain is provided', () => {
    beforeEach(async () => {
      result = await callHandler({}, {})
    })

    it('should respond with a 403 and a missing auth chain error', () => {
      expect(result).toEqual({ status: 403, body: { error: 'Forbidden', message: 'No auth chain provided' } })
    })

    it('should increment the forbidden upload counter', () => {
      expect(mockMetrics.increment).toHaveBeenCalledWith('linker_entity_upload_counter', { status: 'forbidden' })
    })
  })

  describe('and the auth chain is invalid', () => {
    beforeEach(async () => {
      mockLinker.validateAuthChain.mockResolvedValueOnce({ ok: false, signerAddress: '', error: 'Invalid signature' })
      result = await callHandler(createAuthChainFields([{ type: 'SIGNER', payload: '0x123' }]), {})
    })

    it('should respond with a 403 and an invalid auth chain error', () => {
      expect(result).toEqual({ status: 403, body: { error: 'Forbidden', message: 'Invalid auth chain' } })
    })
  })

  describe('and the address is not authorized', () => {
    beforeEach(async () => {
      mockLinker.validateAuthChain.mockResolvedValueOnce({ ok: true, signerAddress: '0xunauthorized' })
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: false })
      result = await callHandler(createAuthChainFields([{ type: 'SIGNER', payload: '0xunauthorized' }]), {})
    })

    it('should respond with a 403 and an address not authorized error', () => {
      expect(result).toEqual({
        status: 403,
        body: { error: 'Forbidden', message: 'Address not authorized to deploy scenes' }
      })
    })

    it('should check authorization with the signer address', () => {
      expect(mockAuthorizations.checkAuthorization).toHaveBeenCalledWith('0xunauthorized')
    })
  })

  describe('and the signer is authorized', () => {
    let entityFile: Buffer
    let entityId: string

    beforeEach(async () => {
      entityFile = Buffer.from(JSON.stringify({ pointers: ['0,0'] }))
      entityId = await hashV1(entityFile)
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })
    })

    describe('and the entityId is missing', () => {
      beforeEach(async () => {
        mockLinker.validateAuthChain.mockResolvedValueOnce({
          ok: true,
          signerAddress: '0xauthorized',
          signedEntityId: entityId
        })
        result = await callHandler(createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]), {})
      })

      it('should respond with a 400 and a missing entity id error', () => {
        expect(result).toEqual({
          status: 400,
          body: { error: 'Bad request', message: 'Missing entity id field in the form data' }
        })
      })

      it('should increment the invalid request counter', () => {
        expect(mockMetrics.increment).toHaveBeenCalledWith('linker_entity_upload_counter', {
          status: 'invalid_request'
        })
      })
    })

    describe('and the entity id is not a content hash', () => {
      beforeEach(async () => {
        mockLinker.validateAuthChain.mockResolvedValueOnce({
          ok: true,
          signerAddress: '0xauthorized',
          signedEntityId: '../not-a-hash'
        })
        result = await callHandler(createEntityFields('../not-a-hash', PARTIAL_FIELD), {})
      })

      it('should respond with a 400 and an invalid entity id error', () => {
        expect(result).toEqual({
          status: 400,
          body: { error: 'Bad request', message: "The entity id '../not-a-hash' is not a valid content hash" }
        })
      })

      it('should not read anything from the catalyst', () => {
        expect(mockLinker.getStagedEntityFile).not.toHaveBeenCalled()
      })
    })

    describe('and the signed entity id does not match the entity id', () => {
      beforeEach(async () => {
        mockLinker.validateAuthChain.mockResolvedValueOnce({
          ok: true,
          signerAddress: '0xauthorized',
          signedEntityId: await hashV1(Buffer.from('something else'))
        })
        result = await callHandler(createEntityFields(entityId), {
          [entityId]: { fieldname: entityId, value: entityFile }
        })
      })

      it('should respond with a 403 rejecting the payload and entity id mismatch', () => {
        expect(result).toEqual({
          status: 403,
          body: { error: 'Forbidden', message: 'Auth chain payload does not match the entity id' }
        })
      })

      it('should not upload to the catalyst', () => {
        expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
      })
    })

    describe('and the signed entity id matches the entity id', () => {
      beforeEach(() => {
        mockLinker.validateAuthChain.mockResolvedValueOnce({
          ok: true,
          signerAddress: '0xauthorized',
          signedEntityId: entityId
        })
      })

      describe('and the entity file is missing', () => {
        beforeEach(async () => {
          result = await callHandler(createEntityFields(entityId), {})
        })

        it('should respond with a 400 and a missing entity file error', () => {
          expect(result).toEqual({ status: 400, body: { error: 'Bad request', message: 'Missing entity file' } })
        })
      })

      describe('and the entity file is larger than the catalyst entity file limit', () => {
        beforeEach(async () => {
          result = await callHandler(createEntityFields(entityId), {
            [entityId]: { fieldname: entityId, value: Buffer.alloc(10 * 1024 * 1024 + 1) }
          })
        })

        it('should respond with a 400 naming the limit', () => {
          expect(result).toEqual({
            status: 400,
            body: { error: 'Bad request', message: 'The entity file exceeds the 10 MiB entity file limit' }
          })
        })

        it('should not check parcel access or upload to the catalyst', () => {
          expect({
            parcelAccess: mockAuthorizations.checkParcelAccess.mock.calls.length,
            upload: mockLinker.uploadToCatalyst.mock.calls.length
          }).toEqual({ parcelAccess: 0, upload: 0 })
        })
      })

      describe('and the file under the entity id does not hash to it', () => {
        let files: Files

        beforeEach(async () => {
          // A decoy under the entity id field while the real entity file travels under another name.
          files = {
            [entityId]: { fieldname: entityId, value: Buffer.from(JSON.stringify({ pointers: ['9,9'] })) },
            other: { fieldname: 'other', value: entityFile }
          }
          result = await callHandler(createEntityFields(entityId), files)
        })

        it('should respond with a 400 and an entity file hash error', () => {
          expect(result).toEqual({
            status: 400,
            body: { error: 'Bad request', message: 'The entity file does not hash to the entity id' }
          })
        })

        it('should not check parcel access or upload to the catalyst', () => {
          expect({
            parcelAccess: mockAuthorizations.checkParcelAccess.mock.calls.length,
            upload: mockLinker.uploadToCatalyst.mock.calls.length
          }).toEqual({ parcelAccess: 0, upload: 0 })
        })
      })

      describe('and the entity file is not valid JSON', () => {
        beforeEach(async () => {
          entityFile = Buffer.from('not valid json{')
          entityId = await hashV1(entityFile)
          mockLinker.validateAuthChain.mockReset()
          mockLinker.validateAuthChain.mockResolvedValueOnce({
            ok: true,
            signerAddress: '0xauthorized',
            signedEntityId: entityId
          })
          result = await callHandler(createEntityFields(entityId), {
            [entityId]: { fieldname: entityId, value: entityFile }
          })
        })

        it('should respond with a 400 and an invalid JSON error', () => {
          expect(result).toEqual({
            status: 400,
            body: { error: 'Bad request', message: 'Entity file is not valid JSON' }
          })
        })

        it('should not upload to the catalyst', () => {
          expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
        })
      })

      describe('and the entity has no pointers array', () => {
        beforeEach(async () => {
          entityFile = Buffer.from('{"foo":"bar"}')
          entityId = await hashV1(entityFile)
          mockLinker.validateAuthChain.mockReset()
          mockLinker.validateAuthChain.mockResolvedValueOnce({
            ok: true,
            signerAddress: '0xauthorized',
            signedEntityId: entityId
          })
          result = await callHandler(createEntityFields(entityId), {
            [entityId]: { fieldname: entityId, value: entityFile }
          })
        })

        it('should respond with a 400 and a missing pointers error', () => {
          expect(result).toEqual({
            status: 400,
            body: { error: 'Bad request', message: 'Entity is missing a valid pointers array' }
          })
        })

        it('should not check parcel access or upload to the catalyst', () => {
          expect({
            parcelAccess: mockAuthorizations.checkParcelAccess.mock.calls.length,
            upload: mockLinker.uploadToCatalyst.mock.calls.length
          }).toEqual({ parcelAccess: 0, upload: 0 })
        })
      })

      describe('and the user does not have access to the parcels', () => {
        beforeEach(async () => {
          entityFile = Buffer.from(JSON.stringify({ pointers: ['0,0', '1,1', '2,2'] }))
          entityId = await hashV1(entityFile)
          mockLinker.validateAuthChain.mockReset()
          mockLinker.validateAuthChain.mockResolvedValueOnce({
            ok: true,
            signerAddress: '0xauthorized',
            signedEntityId: entityId
          })
          mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({
            hasAccess: false,
            missingParcels: ['1,1', '2,2']
          })
          result = await callHandler(createEntityFields(entityId), {
            [entityId]: { fieldname: entityId, value: entityFile }
          })
        })

        it('should respond with a 403 listing the missing parcels', () => {
          expect(result).toEqual({
            status: 403,
            body: { error: 'Forbidden', message: 'Missing access for 2 parcels:\n1,1; 2,2' }
          })
        })

        it('should check parcel access with the signer address and entity pointers', () => {
          expect(mockAuthorizations.checkParcelAccess).toHaveBeenCalledWith('0xauthorized', ['0,0', '1,1', '2,2'])
        })
      })

      describe('and the user has access to the parcels', () => {
        let files: Files

        beforeEach(() => {
          files = { [entityId]: { fieldname: entityId, value: entityFile } }
          mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })
        })

        describe('and the upload to catalyst fails without a status', () => {
          beforeEach(async () => {
            mockLinker.uploadToCatalyst.mockResolvedValueOnce({ success: false, error: 'Catalyst rejected the upload' })
            result = await callHandler(createEntityFields(entityId), files)
          })

          it('should respond with a 500 and the catalyst error message', () => {
            expect(result).toEqual({
              status: 500,
              body: { error: 'Catalyst upload failed', message: 'Catalyst rejected the upload' }
            })
          })

          it('should increment the error upload counter', () => {
            expect(mockMetrics.increment).toHaveBeenCalledWith('linker_entity_upload_counter', { status: 'error' })
          })
        })

        describe('and the upload to catalyst fails with a specific status', () => {
          beforeEach(async () => {
            mockLinker.uploadToCatalyst.mockResolvedValueOnce({
              success: false,
              status: 400,
              error: 'The entity was already deployed'
            })
            result = await callHandler(createEntityFields(entityId), files)
          })

          it('should propagate the catalyst status to the client instead of a 500', () => {
            expect(result).toEqual({
              status: 400,
              body: { error: 'Catalyst upload failed', message: 'The entity was already deployed' }
            })
          })
        })

        describe('and the upload fails with an out-of-range status', () => {
          beforeEach(async () => {
            mockLinker.uploadToCatalyst.mockResolvedValueOnce({ success: false, status: 1000, error: 'weird error' })
            result = await callHandler(createEntityFields(entityId), files)
          })

          it('should clamp the status to 500 rather than emitting an invalid res.statusCode', () => {
            expect(result.status).toBe(500)
          })
        })

        describe('and the catalyst throttles the upload with a Retry-After header', () => {
          beforeEach(async () => {
            mockLinker.uploadToCatalyst.mockResolvedValueOnce({
              success: false,
              status: 429,
              error: 'Too many uploads',
              retryAfter: '30'
            })
            result = await callHandler(createEntityFields(entityId), files)
          })

          it('should count the throttling as a regular upload', () => {
            expect(mockMetrics.increment).toHaveBeenCalledWith('linker_catalyst_throttled_counter', {
              partial: 'false'
            })
          })

          it('should respond with a 429 carrying the catalyst Retry-After header', () => {
            expect(result).toEqual({
              status: 429,
              headers: { 'Retry-After': '30' },
              body: { error: 'Catalyst upload failed', message: 'Too many uploads' }
            })
          })
        })

        describe('and the catalyst answers a regular deployment with a 202', () => {
          beforeEach(async () => {
            mockLinker.uploadToCatalyst.mockResolvedValueOnce({ success: true, status: 202, response: { missing: [] } })
            result = await callHandler(createEntityFields(entityId), files)
          })

          it('should respond with a 200, as only partial batches can be staged', () => {
            expect(result.status).toBe(200)
          })
        })

        describe('and the upload is successful', () => {
          beforeEach(async () => {
            mockLinker.uploadToCatalyst.mockResolvedValueOnce({
              success: true,
              status: 200,
              response: { creationTimestamp: 1700000000000 }
            })
            result = await callHandler(createEntityFields(entityId), files)
          })

          it('should respond with a 200 and the catalyst response', () => {
            expect(result).toEqual({ status: 200, body: { creationTimestamp: 1700000000000 } })
          })

          it('should increment the success upload counter', () => {
            expect(mockMetrics.increment).toHaveBeenCalledWith('linker_entity_upload_counter', { status: 'success' })
          })

          it('should upload the files to the catalyst as a regular deployment', () => {
            expect(mockLinker.uploadToCatalyst).toHaveBeenCalledWith(entityId, files, { partial: false })
          })
        })
      })

      describe('and the partial field has an unrecognised value', () => {
        beforeEach(async () => {
          result = await callHandler(createEntityFields(entityId, { partial: { fieldname: 'partial', value: '1' } }), {
            [entityId]: { fieldname: entityId, value: entityFile }
          })
        })

        it('should respond with a 400 naming the invalid value', () => {
          expect(result).toEqual({
            status: 400,
            body: { error: 'Bad request', message: "Invalid partial field '1', only 'true' is accepted" }
          })
        })
      })

      describe('and the partial query flag is sent without the partial field', () => {
        beforeEach(async () => {
          result = await callHandler(
            createEntityFields(entityId),
            { [entityId]: { fieldname: entityId, value: entityFile } },
            new URL('http://linker/content/entities?partial=true')
          )
        })

        it('should respond with a 400 instead of deploying it as a regular deployment', () => {
          expect(result).toEqual({
            status: 400,
            body: { error: 'Bad request', message: 'The partial query flag must match the partial form field' }
          })
        })

        it('should not upload to the catalyst', () => {
          expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
        })
      })

      describe('and the request is a partial deployment batch for a CIDv0 entity id', () => {
        beforeEach(async () => {
          entityId = await hashV0(entityFile)
          mockLinker.validateAuthChain.mockReset()
          mockLinker.validateAuthChain.mockResolvedValueOnce({
            ok: true,
            signerAddress: '0xauthorized',
            signedEntityId: entityId
          })
          result = await callHandler(createEntityFields(entityId, PARTIAL_FIELD), {
            [entityId]: { fieldname: entityId, value: entityFile }
          })
        })

        it('should respond with a 400 asking for a CIDv1 entity id', () => {
          expect(result).toEqual({
            status: 400,
            body: { error: 'Bad request', message: 'Partial deployments require a CIDv1 entity id' }
          })
        })

        it('should not upload to the catalyst', () => {
          expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
        })
      })

      describe('and the request is a partial deployment batch', () => {
        let fields: Fields

        beforeEach(() => {
          fields = createEntityFields(entityId, PARTIAL_FIELD)
        })

        describe('and the batch includes the entity file', () => {
          let files: Files

          beforeEach(() => {
            files = {
              [entityId]: { fieldname: entityId, value: entityFile },
              bafkreicontent: { fieldname: 'bafkreicontent', value: Buffer.from('content') }
            }
            mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })
          })

          describe('and the catalyst stages the batch with content still missing', () => {
            beforeEach(async () => {
              mockLinker.uploadToCatalyst.mockResolvedValueOnce({
                success: true,
                status: 202,
                response: { missing: ['bafkreimissing'] }
              })
              result = await callHandler(fields, files, new URL('http://linker/content/entities?partial=true'))
            })

            it('should respond with a 202 and the hashes the catalyst still needs', () => {
              expect(result).toEqual({ status: 202, body: { missing: ['bafkreimissing'] } })
            })

            it('should forward every file of the batch as a partial deployment', () => {
              expect(mockLinker.uploadToCatalyst).toHaveBeenCalledWith(entityId, files, { partial: true })
            })

            it('should check parcel access with the pointers of the uploaded entity file', () => {
              expect(mockAuthorizations.checkParcelAccess).toHaveBeenCalledWith('0xauthorized', ['0,0'])
            })

            it('should not read the staged entity file from the catalyst', () => {
              expect(mockLinker.getStagedEntityFile).not.toHaveBeenCalled()
            })

            it('should increment the staged upload counter', () => {
              expect(mockMetrics.increment).toHaveBeenCalledWith('linker_entity_upload_counter', { status: 'staged' })
            })
          })

          describe('and the catalyst publishes the deployment', () => {
            beforeEach(async () => {
              mockLinker.uploadToCatalyst.mockResolvedValueOnce({
                success: true,
                status: 200,
                response: { creationTimestamp: 1700000000000 }
              })
              result = await callHandler(fields, files)
            })

            it('should respond with a 200 and the creation timestamp', () => {
              expect(result).toEqual({ status: 200, body: { creationTimestamp: 1700000000000 } })
            })
          })
        })

        describe('and the batch does not include the entity file', () => {
          let files: Files

          beforeEach(() => {
            files = { bafkreicontent: { fieldname: 'bafkreicontent', value: Buffer.from('content') } }
          })

          describe('and the catalyst has the staged entity file', () => {
            beforeEach(() => {
              mockLinker.getStagedEntityFile.mockResolvedValueOnce(entityFile)
            })

            describe('and the signer has access to its parcels', () => {
              beforeEach(async () => {
                mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })
                mockLinker.uploadToCatalyst.mockResolvedValueOnce({
                  success: true,
                  status: 202,
                  response: { missing: [] }
                })
                result = await callHandler(fields, files)
              })

              it('should check parcel access with the pointers of the staged entity', () => {
                expect(mockAuthorizations.checkParcelAccess).toHaveBeenCalledWith('0xauthorized', ['0,0'])
              })

              it('should forward the batch to the catalyst as a partial deployment', () => {
                expect(mockLinker.uploadToCatalyst).toHaveBeenCalledWith(entityId, files, { partial: true })
              })

              it('should respond with the catalyst 202', () => {
                expect(result).toEqual({ status: 202, body: { missing: [] } })
              })
            })

            describe('and the signer lacks access to its parcels', () => {
              beforeEach(async () => {
                mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({
                  hasAccess: false,
                  missingParcels: ['0,0']
                })
                result = await callHandler(fields, files)
              })

              it('should respond with a 403 listing the missing parcels', () => {
                expect(result).toEqual({
                  status: 403,
                  body: { error: 'Forbidden', message: 'Missing access for 1 parcels:\n0,0' }
                })
              })

              it('should not upload to the catalyst', () => {
                expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
              })
            })
          })

          describe('and the staged file does not hash to the entity id', () => {
            beforeEach(async () => {
              mockLinker.getStagedEntityFile.mockResolvedValueOnce(Buffer.from(JSON.stringify({ pointers: ['9,9'] })))
              result = await callHandler(fields, files)
            })

            it('should respond with a 400 and an entity file hash error', () => {
              expect(result).toEqual({
                status: 400,
                body: { error: 'Bad request', message: 'The entity file does not hash to the entity id' }
              })
            })
          })

          describe('and the catalyst has no staged entity file', () => {
            beforeEach(async () => {
              mockLinker.getStagedEntityFile.mockResolvedValueOnce(undefined)
              result = await callHandler(fields, files)
            })

            it('should respond with a 400 asking for the entity file', () => {
              expect(result).toEqual({
                status: 400,
                body: {
                  error: 'Bad request',
                  message: `The first partial request for an entity must include the entity file '${entityId}'`
                }
              })
            })

            it('should not upload to the catalyst', () => {
              expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
            })
          })

          describe('and the staged entity file is larger than the catalyst entity file limit', () => {
            beforeEach(async () => {
              mockLinker.getStagedEntityFile.mockRejectedValueOnce(new EntityFileTooLargeError(10 * 1024 * 1024))
              result = await callHandler(fields, files)
            })

            it('should respond with a 400 naming the limit', () => {
              expect(result).toEqual({
                status: 400,
                body: { error: 'Bad request', message: 'The entity file exceeds the 10 MiB entity file limit' }
              })
            })
          })

          describe('and reading the staged entity file times out', () => {
            beforeEach(async () => {
              mockLinker.getStagedEntityFile.mockRejectedValueOnce(
                new CatalystHttpError(504, 'The Catalyst timed out reading the staged entity file')
              )
              result = await callHandler(fields, files)
            })

            it('should respond with a 504 so the client retries', () => {
              expect(result).toEqual({
                status: 504,
                body: {
                  error: 'Catalyst request failed',
                  message: 'The Catalyst timed out reading the staged entity file'
                }
              })
            })
          })

          describe('and the catalyst fails to serve the staged entity file', () => {
            beforeEach(async () => {
              mockLinker.getStagedEntityFile.mockRejectedValueOnce(
                new CatalystHttpError(
                  503,
                  'The Catalyst could not serve the staged entity file (status 503)',
                  'raw',
                  '15'
                )
              )
              result = await callHandler(fields, files)
            })

            it('should respond with the catalyst status and Retry-After header without its raw body', () => {
              expect(result).toEqual({
                status: 503,
                headers: { 'Retry-After': '15' },
                body: {
                  error: 'Catalyst request failed',
                  message: 'The Catalyst could not serve the staged entity file (status 503)'
                }
              })
            })
          })
        })
      })
    })
  })
})
