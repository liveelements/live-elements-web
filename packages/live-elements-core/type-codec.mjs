import { AppliedType, ObjectType } from './types.mjs'

/**
 * Serializes and deserializes values through registered codecs and value-class hooks.
 *
 * Value classes own their own wire format via `toJSON()` and `static fromJSON(data, type, typeLookup)`.
 * `TypeCodec` instances instead serialize foreign values through `.toJSON(value)` and
 * `.fromJSON(data, type, typeLookup)`.
 *
 * Built-in codecs support collection, error, promise, and date values. Decoding structural object
 * types keeps undeclared fields while decoding every declared field through its type.
 *
 * Use `TypeCodec.encode(value)` and `TypeCodec.decode(data, type, typeLookup)` as the public entry points.
 */
export class TypeCodec {
    constructor({ toJSON = null, fromJSON = null } = {}) {
        this.toJSON = toJSON
        this.fromJSON = fromJSON
    }

    static for(ctor) {
        return new TypeCodec({
            toJSON: (value) => value.toJSON(),
            fromJSON: (data, type, typeLookup) => ctor.fromJSON(data, type, typeLookup)
        })
    }

    static encode(value) {
        if (value == null)
            return value

        const codec = TypeCodec.builtin.get(value.constructor)
        if (codec?.toJSON)
            return codec.toJSON(value)
        if (typeof value.toJSON === 'function')
            return value.toJSON()
        const proto = Object.getPrototypeOf(value)
        if (proto === Object.prototype || proto === null) {
            const out = {}
            for (const [key, item] of Object.entries(value))
                out[key] = TypeCodec.encode(item)
            return out
        }
        return value
    }

    static decode(data, type, typeLookup = null) {
        if (!type)
            return data

        const cls = type.ctor ?? type.head?.ctor
        const codec = TypeCodec.builtin.get(cls)
        if (codec?.fromJSON)
            return codec.fromJSON(data, type, typeLookup)
        if (typeof cls?.fromJSON === 'function')
            return cls.fromJSON(data, type, typeLookup)
        const fields = type instanceof ObjectType
            ? type.fields
            : type instanceof AppliedType && type.head instanceof ObjectType ? type.fields() : null
        if (fields && data && typeof data === 'object' && !Array.isArray(data)) {
            const out = { ...data }
            for (const [key, fieldType] of Object.entries(fields))
                out[key] = TypeCodec.decode(data[key], fieldType, typeLookup)
            return out
        }
        return data
    }
}

TypeCodec.builtin = new Map([
    [Array, new TypeCodec({
        toJSON: (value) => value.map(TypeCodec.encode),
        fromJSON: (data, type, typeLookup) => (data ?? []).map((item) => TypeCodec.decode(item, type.args?.[0], typeLookup))
    })],
    [Set, new TypeCodec({
        toJSON: (value) => [...value].map(TypeCodec.encode),
        fromJSON: (data, type, typeLookup) => new Set((data ?? []).map((item) => TypeCodec.decode(item, type.args?.[0], typeLookup)))
    })],
    [Map, new TypeCodec({
        toJSON: (value) => [...value].map(([key, item]) => [TypeCodec.encode(key), TypeCodec.encode(item)]),
        fromJSON: (data, type, typeLookup) => new Map((data ?? []).map(([key, item]) => [
            TypeCodec.decode(key, type.args?.[0], typeLookup),
            TypeCodec.decode(item, type.args?.[1], typeLookup)
        ]))
    })],
    [Error, new TypeCodec({
        toJSON: (value) => ({ message: value.message, name: value.name, stack: value.stack }),
        fromJSON: (data) => Object.assign(new Error(data?.message), { name: data?.name, stack: data?.stack })
    })],
    [Date, new TypeCodec({
        toJSON: (value) => Number.isNaN(value.getTime()) ? null : value.toISOString(),
        fromJSON: (data) => {
            if (data == null || typeof data?.getTime === 'function')
                return data
            if (typeof data !== 'string' && typeof data !== 'number')
                throw new TypeError(`Invalid date ${JSON.stringify(data)}.`)
            const value = new Date(data)
            if (Number.isNaN(value.getTime()))
                throw new TypeError(`Invalid date ${JSON.stringify(data)}.`)
            return value
        }
    })],
    [Promise, new TypeCodec({
        fromJSON: (data, type, typeLookup) => TypeCodec.decode(data, type.args?.[0], typeLookup)
    })]
])
