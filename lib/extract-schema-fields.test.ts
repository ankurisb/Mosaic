import { describe, it, expect } from 'vitest'
import { extractSchemaFields } from './tools'

describe('extractSchemaFields', () => {
  it('flattens SQL tables, schema-qualifying only non-public schemas', () => {
    const f = extractSchemaFields({
      connection_id: 'c', dialect: 'postgres', fetched_at: '',
      tables: [
        { schema: 'plant', name: 'machines', columns: [{ name: 'id', type: 'integer' }, { name: 'scrap_count', type: 'integer' }] },
        { schema: 'public', name: 'orders', columns: [{ name: 'total', type: 'numeric' }] },
      ],
    })
    expect(f).toEqual([
      { object_key: 'plant.machines.id', data_type: 'integer' },
      { object_key: 'plant.machines.scrap_count', data_type: 'integer' },
      { object_key: 'orders.total', data_type: 'numeric' },
    ])
  })

  it('covers influx measurements and mongo collections', () => {
    const f = extractSchemaFields({
      connection_id: 'c', dialect: 'influxdb', fetched_at: '',
      measurements: [{ name: 'power', tag_keys: ['dev'], field_keys: [{ name: 'kw', type: 'float' }] }],
      collections: [{ name: 'events', sample_keys: [{ name: 'ts', type: 'date' }] }],
    })
    expect(f).toEqual([
      { object_key: 'power.kw', data_type: 'float' },
      { object_key: 'events.ts', data_type: 'date' },
    ])
  })

  it('returns [] for a null/empty schema', () => {
    expect(extractSchemaFields(null)).toEqual([])
    expect(extractSchemaFields({ connection_id: 'c', dialect: 'x', fetched_at: '' })).toEqual([])
  })
})
