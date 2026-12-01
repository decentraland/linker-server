import { hashV0, hashV1 } from '@dcl/hashing'
import { isEntityFileOf, isPartialEntityId, isValidEntityId } from '../../src/util/entity-id'

describe('when checking whether a file is the entity file of an entity id', () => {
  let file: Buffer

  beforeEach(() => {
    file = Buffer.from(JSON.stringify({ type: 'scene', pointers: ['0,0'] }))
  })

  describe('and the entity id is the CIDv1 of the file', () => {
    let entityId: string

    beforeEach(async () => {
      entityId = await hashV1(file)
    })

    it('should match', async () => {
      expect(await isEntityFileOf(entityId, file)).toBe(true)
    })
  })

  describe('and the entity id is the CIDv0 of the file', () => {
    let entityId: string

    beforeEach(async () => {
      entityId = await hashV0(file)
    })

    it('should match', async () => {
      expect(await isEntityFileOf(entityId, file)).toBe(true)
    })
  })

  describe('and the entity id is the hash of another file', () => {
    let entityId: string

    beforeEach(async () => {
      entityId = await hashV1(Buffer.from(JSON.stringify({ type: 'scene', pointers: ['9,9'] })))
    })

    it('should not match', async () => {
      expect(await isEntityFileOf(entityId, file)).toBe(false)
    })
  })
})

describe('when validating an entity id', () => {
  let cidV0: string
  let cidV1: string

  beforeEach(async () => {
    cidV0 = await hashV0(Buffer.from('entity'))
    cidV1 = await hashV1(Buffer.from('entity'))
  })

  describe('and it is a CIDv1', () => {
    it('should be a valid entity id', () => {
      expect(isValidEntityId(cidV1)).toBe(true)
    })

    it('should be accepted for partial deployments', () => {
      expect(isPartialEntityId(cidV1)).toBe(true)
    })
  })

  describe('and it is a CIDv0', () => {
    it('should be a valid entity id', () => {
      expect(isValidEntityId(cidV0)).toBe(true)
    })

    it('should not be accepted for partial deployments', () => {
      expect(isPartialEntityId(cidV0)).toBe(false)
    })
  })

  describe.each(['', '../status', 'bafkreiexample', 'not-a-hash'])('and it is %p', (entityId) => {
    it('should not be a valid entity id', () => {
      expect(isValidEntityId(entityId)).toBe(false)
    })
  })
})
