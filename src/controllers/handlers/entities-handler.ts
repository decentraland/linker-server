import type { IHttpServerComponent } from '@dcl/core-commons'
import { isErrorWithMessage } from '@dcl/core-commons'
import { InvalidRequestError } from '@dcl/http-commons'
import { EntityFileTooLargeError, InvalidEntityIdError } from '../../logic/linker'
import { parseAuthChainFromFields } from '../../util/auth-chain'
import { CatalystHttpError } from '../../util/CatalystHttpError'
import { MAX_ENTITY_FILE_SIZE_BYTES, isEntityFileOf, isPartialEntityId, isValidEntityId } from '../../util/entity-id'
import { ForbiddenError } from '../errors'
import type { FormHandlerContextWithPath } from '../../types'

/**
 * Handler for the POST /content/entities endpoint
 *
 * Validates authorization and proxies entity uploads to the Catalyst
 *
 * @param context - The request context containing form data and components
 * @returns Upload result or error response
 */
export async function entitiesHandler(
  context: FormHandlerContextWithPath<'logs' | 'metrics' | 'authorizations' | 'linker', '/content/entities'>
): Promise<IHttpServerComponent.IResponse> {
  const {
    formData,
    components: { logs, metrics, authorizations, linker }
  } = context

  const logger = logs.getLogger('entities-handler')

  try {
    logger.info('POST: /content/entities')

    // Parse the auth chain from the form data fields
    const authChain = parseAuthChainFromFields(formData.fields)
    if (!authChain || authChain.length === 0) {
      throw new ForbiddenError('No auth chain provided')
    }

    // Validate the signature
    const validationResult = await linker.validateAuthChain(authChain)
    if (!validationResult.ok) {
      throw new ForbiddenError('Invalid auth chain')
    }

    // Check authorization
    const signerAddress = validationResult.signerAddress
    const authorizationResult = await authorizations.checkAuthorization(signerAddress)
    if (!authorizationResult.authorized) {
      throw new ForbiddenError('Address not authorized to deploy scenes')
    }

    logger.info('Signer found in authorizations list', { signerAddress })

    // Get the entity ID
    const entityIdField = formData.fields.entityId
    if (!entityIdField) {
      throw new InvalidRequestError('Missing entity id field in the form data')
    }

    const entityId = entityIdField.value
    if (!isValidEntityId(entityId)) {
      throw new InvalidEntityIdError(entityId)
    }

    // Ensure the signed payload matches the entity being deployed. Without this
    // check a captured auth chain (which signs its own entityId) could be replayed
    // to deploy arbitrary content under an authorized signer.
    if (validationResult.signedEntityId !== entityId) {
      throw new ForbiddenError('Auth chain payload does not match the entity id')
    }

    const isPartial = parsePartialFlag(formData.fields.partial?.value, context.url.searchParams.get('partial'))
    if (isPartial && !isPartialEntityId(entityId)) {
      throw new InvalidRequestError('Partial deployments require a CIDv1 entity id')
    }

    // Only the first batch of a partial deployment carries the entity file; later batches are
    // checked against the copy staged on the catalyst.
    let entityBytes: Uint8Array | undefined = formData.files[entityId]?.value
    if (!entityBytes && isPartial) {
      entityBytes = await linker.getStagedEntityFile(entityId)
      // Terminal for the client: the catalyst no longer has the upload (expired or never started).
      if (!entityBytes) {
        throw new InvalidRequestError(
          `The first partial request for an entity must include the entity file '${entityId}'`
        )
      }
    }
    if (!entityBytes) {
      throw new InvalidRequestError('Missing entity file')
    }
    if (entityBytes.byteLength > MAX_ENTITY_FILE_SIZE_BYTES) {
      throw new EntityFileTooLargeError(MAX_ENTITY_FILE_SIZE_BYTES)
    }

    // The catalyst picks the entity file by hash, so the pointers checked below must come from that file.
    if (!(await isEntityFileOf(entityId, entityBytes))) {
      throw new InvalidRequestError('The entity file does not hash to the entity id')
    }
    const entityContent = Buffer.from(entityBytes.buffer, entityBytes.byteOffset, entityBytes.byteLength).toString(
      'utf-8'
    )

    let entity: unknown
    try {
      entity = JSON.parse(entityContent)
    } catch {
      throw new InvalidRequestError('Entity file is not valid JSON')
    }

    const pointers = (entity as { pointers?: unknown } | null)?.pointers
    if (!Array.isArray(pointers)) {
      throw new InvalidRequestError('Entity is missing a valid pointers array')
    }

    // Check parcel access
    const accessResult = await authorizations.checkParcelAccess(signerAddress, pointers as string[])
    if (!accessResult.hasAccess) {
      throw new ForbiddenError(
        `Missing access for ${accessResult.missingParcels.length} parcels:\n${accessResult.missingParcels.join('; ')}`
      )
    }

    // Upload to Catalyst
    const uploadResult = await linker.uploadToCatalyst(entityId, formData.files, { partial: isPartial })

    if (!uploadResult.success) {
      // Reflect the catalyst's status (e.g. a 400 "entity already deployed") back to the
      // client instead of collapsing every upstream rejection into a 500.
      const status = toErrorStatus(uploadResult.status)
      const message = uploadResult.error ?? 'Upload failed'
      if (status === 429) {
        metrics.increment('linker_catalyst_throttled_counter', { partial: String(isPartial) })
      }
      logger.warn('Catalyst rejected the entity upload', { status, error: message })
      metrics.increment('linker_entity_upload_counter', { status: 'error' })
      return {
        status,
        ...retryAfterHeaders(uploadResult.retryAfter),
        body: { error: 'Catalyst upload failed', message }
      }
    }

    // A 202 answers a partial batch that left content missing; its body lists the missing hashes.
    const staged = isPartial && uploadResult.status === 202
    metrics.increment('linker_entity_upload_counter', { status: staged ? 'staged' : 'success' })

    return {
      status: staged ? 202 : 200,
      body: uploadResult.response as unknown as IHttpServerComponent.IResponse['body']
    }
  } catch (error) {
    const errorMessage = isErrorWithMessage(error) ? error.message : 'Unknown error'

    if (error instanceof ForbiddenError) {
      logger.warn('Forbidden error in entity upload', { error: errorMessage })
      metrics.increment('linker_entity_upload_counter', { status: 'forbidden' })
      return {
        status: 403,
        body: { error: 'Forbidden', message: error.message }
      }
    }

    if (error instanceof CatalystHttpError) {
      logger.warn('Catalyst request failed in entity upload', { status: error.status, error: errorMessage })
      if (error.status === 429) {
        metrics.increment('linker_catalyst_throttled_counter', { partial: 'true' })
      }
      metrics.increment('linker_entity_upload_counter', { status: 'error' })
      return {
        status: toErrorStatus(error.status),
        ...retryAfterHeaders(error.retryAfter),
        body: { error: 'Catalyst request failed', message: error.message }
      }
    }

    if (
      error instanceof InvalidRequestError ||
      error instanceof InvalidEntityIdError ||
      error instanceof EntityFileTooLargeError
    ) {
      logger.warn('Invalid request in entity upload', { error: errorMessage })
      metrics.increment('linker_entity_upload_counter', { status: 'invalid_request' })
      return {
        status: 400,
        body: { error: 'Bad request', message: error.message }
      }
    }

    logger.error('Error handling entity upload', { error: errorMessage })
    metrics.increment('linker_entity_upload_counter', { status: 'error' })

    return {
      status: 500,
      body: { error: 'Internal server error', message: errorMessage }
    }
  }
}

// Only `partial=true` marks a batch, and the query flag the client also sends must agree with the field.
function parsePartialFlag(field: string | undefined, query: string | null | undefined): boolean {
  if (field !== undefined && field !== 'true') {
    throw new InvalidRequestError(`Invalid partial field '${field}', only 'true' is accepted`)
  }
  if (query !== null && query !== undefined && query !== field) {
    throw new InvalidRequestError('The partial query flag must match the partial form field')
  }
  return field === 'true'
}

// A thrown error can carry an arbitrary numeric status, which would make the server throw writing res.statusCode.
function toErrorStatus(status: number | undefined): number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
}

function retryAfterHeaders(retryAfter: string | undefined): { headers?: Record<string, string> } {
  return retryAfter ? { headers: { 'Retry-After': retryAfter } } : {}
}
