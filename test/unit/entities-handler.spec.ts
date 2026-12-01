import type { ILoggerComponent, IMetricsComponent } from '@well-known-components/interfaces'
import type { IHttpServerComponent } from '@dcl/core-commons'
import { entitiesHandler } from '../../src/controllers/handlers/entities-handler'
import { createAuthorizationsMockedComponent } from '../mocks/authorizations-component-mock'
import { createLinkerMockedComponent } from '../mocks/linker-component-mock'
import { createLogsMockedComponent } from '../mocks/logger-component-mock'
import { createMetricsMockedComponent } from '../mocks/metrics-component-mock'
import type { IAuthorizationsComponent } from '../../src/logic/authorizations'
import type { ILinkerComponent } from '../../src/logic/linker'
import type { metricDeclarations } from '../../src/metrics'

type MetricsKeys = keyof typeof metricDeclarations

/**
 * Helper to create auth chain fields in the multipart format
 */
function createAuthChainFields(authChain: Array<{ type: string; payload: string; signature?: string }>) {
  const fields: Record<string, { fieldname: string; value: string }> = {}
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

describe('when calling the entities handler', () => {
  let mockLogs: jest.Mocked<ILoggerComponent>
  let mockMetrics: jest.Mocked<IMetricsComponent<MetricsKeys>>
  let mockAuthorizations: jest.Mocked<IAuthorizationsComponent>
  let mockLinker: jest.Mocked<ILinkerComponent>

  beforeEach(() => {
    mockLogs = createLogsMockedComponent()
    mockMetrics = createMetricsMockedComponent()
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('and no auth chain is provided', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockLinker = createLinkerMockedComponent()

      result = await entitiesHandler({
        formData: {
          fields: {},
          files: {}
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 403 with a forbidden error', () => {
      expect(result.status).toBe(403)
      expect(result.body).toEqual({ error: 'Forbidden', message: 'No auth chain provided' })
    })

    it('should increment the forbidden upload counter', () => {
      expect(mockMetrics.increment).toHaveBeenCalledWith('linker_entity_upload_counter', { status: 'forbidden' })
    })
  })

  describe('and the auth chain is invalid', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({ ok: false, signerAddress: '', error: 'Invalid signature' })

      result = await entitiesHandler({
        formData: {
          fields: createAuthChainFields([{ type: 'SIGNER', payload: '0x123' }]),
          files: {}
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 403 with an invalid auth chain error', () => {
      expect(result.status).toBe(403)
      expect(result.body).toEqual({ error: 'Forbidden', message: 'Invalid auth chain' })
    })
  })

  describe('and the address is not authorized', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: false })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({ ok: true, signerAddress: '0xunauthorized' })

      result = await entitiesHandler({
        formData: {
          fields: createAuthChainFields([{ type: 'SIGNER', payload: '0xunauthorized' }]),
          files: {}
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 403 with an address not authorized error', () => {
      expect(result.status).toBe(403)
      expect(result.body).toEqual({ error: 'Forbidden', message: 'Address not authorized to deploy scenes' })
    })

    it('should check authorization with the signer address', () => {
      expect(mockAuthorizations.checkAuthorization).toHaveBeenCalledWith('0xunauthorized')
    })
  })

  describe('and the entityId is missing', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })

      result = await entitiesHandler({
        formData: {
          fields: createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
          files: {}
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 400 with a missing entity id error', () => {
      expect(result.status).toBe(400)
      expect(result.body).toEqual({ error: 'Bad request', message: 'Missing entity id field in the form data' })
    })

    it('should increment the invalid request counter', () => {
      expect(mockMetrics.increment).toHaveBeenCalledWith('linker_entity_upload_counter', { status: 'invalid_request' })
    })
  })

  describe('and the entity file is missing', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {}
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 400 with a missing entity file error', () => {
      expect(result.status).toBe(400)
      expect(result.body).toEqual({ error: 'Bad request', message: 'Missing entity file' })
    })
  })

  describe('and the signed entity id does not match the entity id', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreisignedsomethingelse'
      })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {
            bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from('{"pointers":["0,0"]}') }
          }
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 403 rejecting the payload/entity-id mismatch', () => {
      expect(result.status).toBe(403)
      expect(result.body).toEqual({ error: 'Forbidden', message: 'Auth chain payload does not match the entity id' })
    })

    it('should not upload to the catalyst', () => {
      expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
    })
  })

  describe('and the user does not have access to the parcels', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })
      mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({
        hasAccess: false,
        missingParcels: ['1,1', '2,2']
      })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })

      const entityContent = JSON.stringify({ pointers: ['0,0', '1,1', '2,2'] })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {
            bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from(entityContent) }
          }
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 403 with a missing access error', () => {
      expect(result.status).toBe(403)
      expect(result.body).toEqual({
        error: 'Forbidden',
        message: 'Missing access for 2 parcels:\n1,1; 2,2'
      })
    })

    it('should check parcel access with the signer address and entity pointers', () => {
      expect(mockAuthorizations.checkParcelAccess).toHaveBeenCalledWith('0xauthorized', ['0,0', '1,1', '2,2'])
    })
  })

  describe('and the entity file is not valid JSON', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {
            bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from('not valid json{') }
          }
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 400 with an invalid JSON error', () => {
      expect(result.status).toBe(400)
      expect(result.body).toEqual({ error: 'Bad request', message: 'Entity file is not valid JSON' })
    })

    it('should not upload to the catalyst', () => {
      expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
    })
  })

  describe('and the entity has no pointers array', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {
            bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from('{"foo":"bar"}') }
          }
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 400 with a missing pointers error', () => {
      expect(result.status).toBe(400)
      expect(result.body).toEqual({ error: 'Bad request', message: 'Entity is missing a valid pointers array' })
    })

    it('should not check parcel access or upload to the catalyst', () => {
      expect(mockAuthorizations.checkParcelAccess).not.toHaveBeenCalled()
      expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
    })
  })

  describe('and the upload to catalyst fails', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })
      mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })
      mockLinker.uploadToCatalyst.mockResolvedValueOnce({ success: false, error: 'Catalyst rejected the upload' })

      const entityContent = JSON.stringify({ pointers: ['0,0'] })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {
            bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from(entityContent) }
          }
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should fall back to status 500 with the catalyst error message when no status is provided', () => {
      expect(result.status).toBe(500)
      expect(result.body).toEqual({ error: 'Catalyst upload failed', message: 'Catalyst rejected the upload' })
    })

    it('should increment the error upload counter', () => {
      expect(mockMetrics.increment).toHaveBeenCalledWith('linker_entity_upload_counter', { status: 'error' })
    })
  })

  describe('and the upload to catalyst fails with a specific status', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })
      mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })
      mockLinker.uploadToCatalyst.mockResolvedValueOnce({
        success: false,
        status: 400,
        error: 'The entity was already deployed'
      })

      const entityContent = JSON.stringify({ pointers: ['0,0'] })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {
            bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from(entityContent) }
          }
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should propagate the catalyst status to the client instead of a 500', () => {
      expect(result.status).toBe(400)
      expect(result.body).toEqual({ error: 'Catalyst upload failed', message: 'The entity was already deployed' })
    })
  })

  describe('and the upload fails with an out-of-range status', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })
      mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })
      // A thrown error could carry an arbitrary numeric status (e.g. 1000) via fromUnknown.
      mockLinker.uploadToCatalyst.mockResolvedValueOnce({ success: false, status: 1000, error: 'weird error' })

      const entityContent = JSON.stringify({ pointers: ['0,0'] })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {
            bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from(entityContent) }
          }
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should clamp an invalid status to 500 rather than emitting an invalid res.statusCode', () => {
      expect(result.status).toBe(500)
    })
  })

  describe('and the upload is successful', () => {
    let result: IHttpServerComponent.IResponse
    let catalystResponse: object

    beforeEach(async () => {
      catalystResponse = { createdAt: Date.now() }

      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })
      mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })
      mockLinker.uploadToCatalyst.mockResolvedValueOnce({ success: true, response: catalystResponse })

      const entityContent = JSON.stringify({ pointers: ['0,0'] })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {
            bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from(entityContent) }
          }
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should return status 200 with the catalyst response', () => {
      expect(result.status).toBe(200)
      expect(result.body).toEqual(catalystResponse)
    })

    it('should increment the success upload counter', () => {
      expect(mockMetrics.increment).toHaveBeenCalledWith('linker_entity_upload_counter', { status: 'success' })
    })

    it('should call uploadToCatalyst with the entityId and files as a regular deployment', () => {
      expect(mockLinker.uploadToCatalyst).toHaveBeenCalledWith(
        'bafkreiexample',
        { bafkreiexample: { fieldname: 'bafkreiexample', value: expect.any(Buffer) } },
        { partial: false }
      )
    })
  })

  describe('and the catalyst throttles the upload with a Retry-After header', () => {
    let result: IHttpServerComponent.IResponse

    beforeEach(async () => {
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })
      mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })

      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })
      mockLinker.uploadToCatalyst.mockResolvedValueOnce({
        success: false,
        status: 429,
        error: 'Too many uploads',
        retryAfter: '30'
      })

      result = await entitiesHandler({
        formData: {
          fields: {
            ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
            entityId: { fieldname: 'entityId', value: 'bafkreiexample' }
          },
          files: {
            bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from(JSON.stringify({ pointers: ['0,0'] })) }
          }
        },
        components: {
          logs: mockLogs,
          metrics: mockMetrics,
          authorizations: mockAuthorizations,
          linker: mockLinker
        }
      } as never)
    })

    it('should respond with a 429 carrying the catalyst Retry-After header', () => {
      expect(result).toEqual({
        status: 429,
        headers: { 'Retry-After': '30' },
        body: { error: 'Catalyst upload failed', message: 'Too many uploads' }
      })
    })
  })

  describe('and the request is a partial deployment batch', () => {
    let fields: Record<string, { fieldname: string; value: string }>

    beforeEach(() => {
      fields = {
        ...createAuthChainFields([{ type: 'SIGNER', payload: '0xauthorized' }]),
        entityId: { fieldname: 'entityId', value: 'bafkreiexample' },
        partial: { fieldname: 'partial', value: 'true' }
      }
      mockAuthorizations = createAuthorizationsMockedComponent()
      mockAuthorizations.checkAuthorization.mockResolvedValueOnce({ authorized: true, parcels: ['0,0'] })
      mockLinker = createLinkerMockedComponent()
      mockLinker.validateAuthChain.mockResolvedValueOnce({
        ok: true,
        signerAddress: '0xauthorized',
        signedEntityId: 'bafkreiexample'
      })
    })

    describe('and the batch includes the entity file', () => {
      let files: Record<string, { fieldname: string; value: Buffer }>

      beforeEach(() => {
        files = {
          bafkreiexample: { fieldname: 'bafkreiexample', value: Buffer.from(JSON.stringify({ pointers: ['0,0'] })) },
          bafkreicontent: { fieldname: 'bafkreicontent', value: Buffer.from('content') }
        }
        mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })
      })

      describe('and the catalyst stages the batch with content still missing', () => {
        let result: IHttpServerComponent.IResponse

        beforeEach(async () => {
          mockLinker.uploadToCatalyst.mockResolvedValueOnce({
            success: true,
            status: 202,
            response: { missing: ['bafkreimissing'] }
          })

          result = await entitiesHandler({
            formData: { fields, files },
            components: {
              logs: mockLogs,
              metrics: mockMetrics,
              authorizations: mockAuthorizations,
              linker: mockLinker
            }
          } as never)
        })

        it('should respond with a 202 and the hashes the catalyst still needs', () => {
          expect(result).toEqual({ status: 202, body: { missing: ['bafkreimissing'] } })
        })

        it('should forward every file of the batch as a partial deployment', () => {
          expect(mockLinker.uploadToCatalyst).toHaveBeenCalledWith('bafkreiexample', files, { partial: true })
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
        let result: IHttpServerComponent.IResponse

        beforeEach(async () => {
          mockLinker.uploadToCatalyst.mockResolvedValueOnce({
            success: true,
            status: 200,
            response: { creationTimestamp: 1700000000000 }
          })

          result = await entitiesHandler({
            formData: { fields, files },
            components: {
              logs: mockLogs,
              metrics: mockMetrics,
              authorizations: mockAuthorizations,
              linker: mockLinker
            }
          } as never)
        })

        it('should respond with a 200 and the creation timestamp', () => {
          expect(result).toEqual({ status: 200, body: { creationTimestamp: 1700000000000 } })
        })
      })
    })

    describe('and the batch does not include the entity file', () => {
      let files: Record<string, { fieldname: string; value: Buffer }>

      beforeEach(() => {
        files = { bafkreicontent: { fieldname: 'bafkreicontent', value: Buffer.from('content') } }
      })

      describe('and the catalyst has the staged entity file', () => {
        beforeEach(() => {
          mockLinker.getStagedEntityFile.mockResolvedValueOnce(JSON.stringify({ pointers: ['5,5'] }))
        })

        describe('and the signer has access to its parcels', () => {
          let result: IHttpServerComponent.IResponse

          beforeEach(async () => {
            mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: true, missingParcels: [] })
            mockLinker.uploadToCatalyst.mockResolvedValueOnce({
              success: true,
              status: 202,
              response: { missing: [] }
            })

            result = await entitiesHandler({
              formData: { fields, files },
              components: {
                logs: mockLogs,
                metrics: mockMetrics,
                authorizations: mockAuthorizations,
                linker: mockLinker
              }
            } as never)
          })

          it('should check parcel access with the pointers of the staged entity', () => {
            expect(mockAuthorizations.checkParcelAccess).toHaveBeenCalledWith('0xauthorized', ['5,5'])
          })

          it('should forward the batch to the catalyst as a partial deployment', () => {
            expect(mockLinker.uploadToCatalyst).toHaveBeenCalledWith('bafkreiexample', files, { partial: true })
          })

          it('should respond with the catalyst 202', () => {
            expect(result).toEqual({ status: 202, body: { missing: [] } })
          })
        })

        describe('and the signer lacks access to its parcels', () => {
          let result: IHttpServerComponent.IResponse

          beforeEach(async () => {
            mockAuthorizations.checkParcelAccess.mockResolvedValueOnce({ hasAccess: false, missingParcels: ['5,5'] })

            result = await entitiesHandler({
              formData: { fields, files },
              components: {
                logs: mockLogs,
                metrics: mockMetrics,
                authorizations: mockAuthorizations,
                linker: mockLinker
              }
            } as never)
          })

          it('should respond with a 403 listing the missing parcels', () => {
            expect(result).toEqual({
              status: 403,
              body: { error: 'Forbidden', message: 'Missing access for 1 parcels:\n5,5' }
            })
          })

          it('should not upload to the catalyst', () => {
            expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
          })
        })
      })

      describe('and the catalyst has no staged entity file', () => {
        let result: IHttpServerComponent.IResponse

        beforeEach(async () => {
          mockLinker.getStagedEntityFile.mockResolvedValueOnce(undefined)

          result = await entitiesHandler({
            formData: { fields, files },
            components: {
              logs: mockLogs,
              metrics: mockMetrics,
              authorizations: mockAuthorizations,
              linker: mockLinker
            }
          } as never)
        })

        it('should respond with a 400 asking for the entity file', () => {
          expect(result).toEqual({
            status: 400,
            body: {
              error: 'Bad request',
              message: "The first partial request for an entity must include the entity file 'bafkreiexample'"
            }
          })
        })

        it('should not upload to the catalyst', () => {
          expect(mockLinker.uploadToCatalyst).not.toHaveBeenCalled()
        })
      })
    })
  })
})
