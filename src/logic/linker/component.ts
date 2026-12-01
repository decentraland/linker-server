import { Wallet } from '@ethersproject/wallet'
import { createContentClient } from 'dcl-catalyst-client'
import type { IConfigComponent, ILoggerComponent } from '@well-known-components/interfaces'
import { type IFetchComponent, isErrorWithMessage } from '@dcl/core-commons'
import { Authenticator } from '@dcl/crypto'
import { InvalidRequestError } from '@dcl/http-commons'
import { type AuthChain, AuthLinkType } from '@dcl/schemas'
import { CatalystHttpError } from '../../util/CatalystHttpError'
import { isValidEntityId } from '../../util/entity-id'
import type { ILinkerComponent, UploadFiles, UploadOptions, UploadResult, ValidationResult } from './types'
import type { ISecretsComponent } from '../../adapters/secrets'

// Catalyst deployments accept an optional 10-minute window plus the custom origin/timeout
// headers the linker has always sent.
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000
const UPLOAD_HEADERS = Object.freeze({ 'x-upload-origin': 'dcl_linker', 'X-Extend-CF-Timeout': '600' })
const STAGED_ENTITY_TIMEOUT_MS = 30 * 1000
// The Catalyst's own cap on entity files.
const MAX_ENTITY_FILE_SIZE_BYTES = 10 * 1024 * 1024

// Reads a response body, giving up once it exceeds maxBytes so a large file is never buffered.
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = () => new InvalidRequestError('The entity id does not name an entity file')
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel()
    throw tooLarge()
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
    size += read.value.byteLength
    if (size > maxBytes) {
      await reader?.cancel()
      throw tooLarge()
    }
    chunks.push(read.value)
  }
  return Buffer.concat(chunks)
}

/**
 * Creates the Linker component
 *
 * Handles entity validation and uploading:
 * 1. Validates auth chains
 * 2. Signs entities with the server wallet
 * 3. Uploads entities to the Catalyst
 *
 * @param components Required components: config, logs, secrets
 * @returns ILinkerComponent implementation
 */
export async function createLinkerComponent(components: {
  config: IConfigComponent
  logs: ILoggerComponent
  secrets: ISecretsComponent
  fetcher: IFetchComponent
}): Promise<ILinkerComponent> {
  const { config, logs, secrets, fetcher } = components
  const logger = logs.getLogger('linker-component')

  const [catalystDomain, awsSecretId] = await Promise.all([
    config.requireString('CATALYST_DOMAIN'),
    config.requireString('AWS_SECRET_ID')
  ])

  const contentClient = createContentClient({ url: `https://${catalystDomain}/content`, fetcher })

  /**
   * Validates an auth chain signature
   *
   * @param authChain - The auth chain to validate
   * @returns Validation result with signer address if valid
   */
  async function validateAuthChain(authChain: AuthChain): Promise<ValidationResult> {
    const authSignedEntity = authChain.find((a) => a.type === AuthLinkType.ECDSA_PERSONAL_SIGNED_ENTITY)
    if (!authSignedEntity?.signature) {
      return { ok: false, signerAddress: '', error: 'No signature' }
    }

    const validationResult = await Authenticator.validateSignature(
      authSignedEntity.payload,
      authChain,
      null as unknown as Parameters<typeof Authenticator.validateSignature>[2]
    )

    if (!validationResult.ok) {
      return { ok: false, signerAddress: '', error: 'Invalid signature' }
    }

    const signerAddress = Authenticator.ownerAddress(authChain)
    return { ok: true, signerAddress, signedEntityId: authSignedEntity.payload }
  }

  /**
   * Uploads an entity to the Catalyst
   *
   * @param entityId - The entity ID
   * @param files - The files to upload (from multipart form data)
   * @param options - Upload options
   * @returns Upload result
   */
  async function uploadToCatalyst(
    entityId: string,
    files: UploadFiles,
    options: UploadOptions = {}
  ): Promise<UploadResult> {
    try {
      // Get secret and create wallet
      const secretString = await secrets.getSecret(awsSecretId)
      const secretJson = JSON.parse(secretString)
      const wallet = new Wallet(secretJson.private_key)

      // Sign the entity with the server wallet
      const sig = await wallet.signMessage(entityId)
      const authChain = Authenticator.createSimpleAuthChain(entityId, wallet.address.toString(), sig)

      logger.info('Uploading to Catalyst', { catalystDomain, entityId, partial: String(!!options.partial) })

      const response = options.partial
        ? await postPartialBatch(entityId, files, authChain)
        : await deployEntity(entityId, files, authChain)

      if (!response.ok) {
        const rawResponse = await response.text()
        const httpError = CatalystHttpError.fromResponse(response.status, rawResponse)
        logger.error('Catalyst upload failed', { status: response.status, response: rawResponse })
        return {
          success: false,
          status: httpError.status,
          error: httpError.message,
          retryAfter: response.headers?.get('retry-after') ?? undefined
        }
      }

      // The deploy succeeded (2xx). Parse the JSON body when present, but don't fail a
      // successful upload just because the body is empty or not valid JSON.
      const rawBody = await response.text()
      let ret: unknown = rawBody
      if (rawBody) {
        try {
          ret = JSON.parse(rawBody)
        } catch {
          ret = rawBody
        }
      }
      logger.info('Catalyst post response', { status: response.status, response: JSON.stringify(ret) })

      return { success: true, status: response.status, response: ret }
    } catch (error) {
      const errorMessage = isErrorWithMessage(error) ? error.message : 'Unknown error'
      logger.error('Error uploading to Catalyst', { error: errorMessage })

      // Convert known Catalyst error message into a structured HttpError
      const parsed = CatalystHttpError.fromUnknown(error)
      if (parsed) {
        return { success: false, status: parsed.status, error: parsed.message }
      }

      return { success: false, error: errorMessage }
    }
  }

  async function deployEntity(entityId: string, files: UploadFiles, authChain: AuthChain): Promise<Response> {
    // The multipart field names are the content hashes (the entity file is keyed by entityId).
    const filesMap = new Map<string, Uint8Array>()
    for (const [filename, file] of Object.entries(files)) {
      filesMap.set(filename, file.value)
    }
    logger.debug('Prepared files for deployment', { fileCount: filesMap.size })

    // `deploy` returns the raw fetch Response and does not throw on HTTP errors,
    // so the caller inspects the status.
    return (await contentClient.deploy(
      { entityId, files: filesMap, authChain },
      { headers: UPLOAD_HEADERS, timeout: UPLOAD_TIMEOUT_MS }
    )) as Response
  }

  // Forwards exactly the files of one batch; the client drives batching and resumption.
  async function postPartialBatch(entityId: string, files: UploadFiles, authChain: AuthChain): Promise<Response> {
    const form = new FormData()
    form.append('entityId', entityId)
    form.append('partial', 'true')
    authChain.forEach((link, index) => {
      form.append(`authChain[${index}][type]`, link.type)
      form.append(`authChain[${index}][payload]`, link.payload)
      form.append(`authChain[${index}][signature]`, link.signature ?? '')
    })
    for (const [hash, file] of Object.entries(files)) {
      form.append(hash, new Blob([file.value as Uint8Array<ArrayBuffer>]), hash)
    }
    logger.debug('Prepared partial deployment batch', { fileCount: Object.keys(files).length })

    return fetcher.fetch(`https://${catalystDomain}/content/entities?partial=true`, {
      method: 'POST',
      body: form,
      headers: UPLOAD_HEADERS,
      timeout: UPLOAD_TIMEOUT_MS
    })
  }

  /**
   * Reads the entity file of a partial deployment staged on the Catalyst
   *
   * @param entityId - The entity ID
   * @returns The entity file contents, or undefined when the Catalyst doesn't have it
   */
  async function getStagedEntityFile(entityId: string): Promise<Uint8Array | undefined> {
    if (!isValidEntityId(entityId)) {
      throw new InvalidRequestError('The entity id is not a valid content hash')
    }
    const response = await fetcher.fetch(`https://${catalystDomain}/content/contents/${entityId}`, {
      timeout: STAGED_ENTITY_TIMEOUT_MS
    })
    if (response.status === 404) {
      await response.body?.cancel()
      return undefined
    }
    if (!response.ok) {
      const rawResponse = await response.text()
      throw new CatalystHttpError(
        response.status,
        `The Catalyst could not serve the staged entity file (status ${response.status})`,
        rawResponse,
        response.headers.get('retry-after') ?? undefined
      )
    }
    return readCapped(response, MAX_ENTITY_FILE_SIZE_BYTES)
  }

  return {
    validateAuthChain,
    uploadToCatalyst,
    getStagedEntityFile
  }
}
