/**
 * Runtime type system.
 *
 * Five concrete type classes: `PrimitiveType`, `ObjectType` (class or structural), `FunctionType`,
 * `AppliedType` (a use of a generic) and `TypeVariable`. Types aren't interned: compare them with
 * `equals()`. Only primitives (`Type.number`, …) and class types (one per constructor) are unique
 * instances. 
 */


/**
 * The abstract base of every type. Holds the rules all types share and the JSON entry points.
 */
export class Type{
    constructor(){
        if (new.target === Type)
            throw new Error('Type is abstract.')
    }

    /**
     * Variables used in this type but declared outside it: not in its own `typeParams` or those of a
     * generic inside it. Empty means the type is fully known. Types made of other types override this.
     * @returns {Set<TypeVariable>}
     */
    undeclaredVariables(){ return new Set() }

    /**
     * Structural equality (§3.2). Generic definitions are equal when they differ only in the names of
     * their type parameters. Primitives, class types and variables are compared by identity; other
     * classes extend this.
     * @param {Type} other
     * @returns {boolean}
     */
    equals(other){ return this === other }

    /**
     * Assignability (§3.4). These are the rules every type shares; `ObjectType`, `FunctionType` and
     * `AppliedType` add their own when these don't accept the target. `any` is assignable to a
     * type variable, but not to a concrete type.
     * @param {Type} target
     * @returns {boolean}
     */
    isAssignableTo(target){
        if (this === target || target === Type.any)
            return true
        return target instanceof TypeVariable
    }

    /**
     * Whether a runtime value has this type (§3.5).
     * @param {*} _value
     * @returns {boolean}
     */
    matches(_value){ return false }

    /**
     * A label for display. Like `toString()`, but named structural types show their name.
     * @returns {string}
     */
    label(){ return this.toString() }

    /**
     * The class type for `ctor`: the declared one, or a new one without fields. The same instance as
     * `ObjectType.forClass(ctor)`.
     * @param {Function} ctor
     * @returns {ObjectType}
     */
    static for(ctor){
        if (ctor === null || (typeof ctor !== 'function' && typeof ctor !== 'object'))
            throw new TypeError(`Type.for() expects a class, got ${String(ctor)}.`)
        return ObjectType.__classTypeCache.get(ctor) ?? ObjectType.forClass(ctor)
    }

    /**
     * Whether `ref` is a class (by its source) or one of `TypeLookup.builtins`.
     * @param {*} ref
     * @returns {boolean}
     */
    static isClass(ref){
        return typeof ref === 'function' && (
            /^class\s/.test(Function.prototype.toString.call(ref)) ||
            TypeLookup.builtins.includes(ref)
        )
    }

    /**
     * How JSON refers to a class: its `meta.uri` when it has one, otherwise its name.
     * @param {Function} ref
     * @returns {string}
     */
    static classReference(ref){
        return ref.meta && ref.meta.uri ? ref.meta.uri : ref.name
    }

    /**
     * The class name: the part of `classReference` after the last `@`.
     * @param {Function} ref
     * @returns {string}
     */
    static className(ref){
        const clsRef = Type.classReference(ref)
        const separatorIndex = clsRef.lastIndexOf('@')
        return separatorIndex < 0 ? clsRef : clsRef.substring(separatorIndex + 1)
    }

    static __sameClass(a, b){
        if (a === b)
            return true
        return !!a?.meta?.uri && a.meta.uri === b?.meta?.uri
    }

    static __isSubclass(a, b){
        return Type.__sameClass(a, b)
            || (typeof a === 'function' && typeof b === 'function' && a.prototype instanceof b)
    }

    /**
     * Decodes type JSON (§5). Every type class has this signature; this one dispatches on the `_` tag.
     * @param {string | object} data
     * @param {TypeLookup | null} [typeLookup] resolves class references to constructors.
     * @param {Array<Map<string, TypeVariable>>} [scopes] the type parameters of the enclosing generics,
     *     innermost last, for resolving `Var`s by name.
     * @returns {Type}
     */
    static fromJSON(data, typeLookup = null, scopes = []){
        if (typeof data === 'string')
            return PrimitiveType.fromJSON(data)
        return Type.kindFromString(data?._).fromJSON(data, typeLookup, scopes)
    }

    /**
     * The class references (`Type.classReference(ctor)`: uris or names) in type JSON, without decoding
     * it: every `ctor` and every string `head`. Callers use them to build the `TypeLookup` for
     * `fromJSON`.
     * @param {string | object} data
     * @returns {string[]} deduplicated.
     */
    static classReferencesInJSON(data){
        return typeof data === 'string' ? [] : [...new Set(Type.kindFromString(data?._).classReferencesInJSON(data))]
    }

    /**
     * The type class for a JSON `_` tag (§5). Primitives are plain strings and have no tag.
     * @param {string} tag
     * @returns {typeof Type}
     * @throws when the tag is unknown.
     */
    static kindFromString(tag){
        switch (tag){
            case 'Object'  : return ObjectType
            case 'Function': return FunctionType
            case 'Applied' : return AppliedType
            case 'Var'     : return TypeVariable
            default        : throw new Error(`Type decoding: unknown type ${JSON.stringify(tag)}.`)
        }
    }
}

/**
 * `number`, `string`, `boolean`, `bigint`, `symbol`, `null`, `undefined` and `any`. Each is a unique
 * instance on `Type` (`Type.number`, …), identified by its `Symbol.for('primitive:…')`.
 */
export class PrimitiveType extends Type{
    static symbols = {
        number   : Symbol.for('primitive:number'),
        string   : Symbol.for('primitive:string'),
        boolean  : Symbol.for('primitive:boolean'),
        bigint   : Symbol.for('primitive:bigint'),
        symbol   : Symbol.for('primitive:symbol'),
        null     : Symbol.for('primitive:null'),
        undefined: Symbol.for('primitive:undefined'),
        any      : Symbol.for('primitive:any')
    }

    constructor(symbol){
        super()
        this.symbol = symbol
        this.name = symbol.description.slice('primitive:'.length)
    }

    /**
     * @param {symbol} symbol one of `PrimitiveType.symbols`.
     * @returns {PrimitiveType} the unique instance, the same as `Type.number` etc.
     */
    static for(symbol){
        const primitive = typeof symbol === 'symbol' ? Type[symbol.description?.slice('primitive:'.length)] : null
        if (!(primitive instanceof PrimitiveType) || primitive.symbol !== symbol)
            throw new Error(`Unknown primitive ${String(symbol)}.`)
        return primitive
    }

    matches(value){
        switch (this.name) {
            case 'null'     : return value === null
            case 'undefined': return value === undefined
            case 'any'      : return true
            default         : return typeof value === this.name
        }
    }

    toString(){ return this.name }
    toJSON(){ return this.name }

    static fromJSON(name){
        if (!Object.hasOwn(PrimitiveType.symbols, name))
            throw new Error(`Unknown primitive "${name}".`)
        return PrimitiveType.for(PrimitiveType.symbols[name])
    }
}

for (const [name, symbol] of Object.entries(PrimitiveType.symbols))
    Object.defineProperty(Type, name, { value: new PrimitiveType(symbol), enumerable: true })

/**
 * A type parameter of a generic definition. A name with an identity: two definitions' `T` are
 * different variables.
 */
export class TypeVariable extends Type{

    /**
     * Created only by generic builders (`forGeneric`, `forGenericClass`).
     * @param {string} name
     */
    constructor(name){
        super()
        this.name = String(name)
    }

    undeclaredVariables(){ return new Set([this]) }


    matches(_value){ return true }

    toString(){ return this.name }
    toJSON(){ return { _: 'Var', name: this.name } }

    /**
     * Resolves against the innermost enclosing generic that declares the name.
     * @param {{ name: string }} data
     * @param {TypeLookup | null} [_typeLookup]
     * @param {Array<Map<string, TypeVariable>>} [scopes]
     * @returns {TypeVariable}
     */
    static fromJSON(data, _typeLookup = null, scopes = []){
        for (let i = scopes.length - 1; i >= 0; --i){
            const found = scopes[i].get(data.name)
            if (found)
                return found
        }
        throw new Error(`Type decoding: type variable "${data.name}" is not declared by an enclosing generic.`)
    }

    static classReferencesInJSON(){ return [] }
}

/**
 * A class type (`ctor` set; one per constructor) or a structural type (`fields`, optional `name`).
 * Generic when `typeParams` isn't empty.
 */
export class ObjectType extends Type{
    /** @type {WeakMap<Function, ObjectType>} one class type per constructor. */
    static __classTypeCache = new WeakMap()

    /** Keeps `fields` and `typeParams` as given; the factories copy objects that come from callers. */
    constructor(ctor, fields, name = null, typeParams = []){
        super()
        this.ctor = ctor
        this.name = name
        this.typeParams = typeParams
        this.fields = fields
    }

    /**
     * A plain name is returned as it is.
     * @param {string} name a structural type's `name`.
     * @returns {string}
     */
    static nameOfUri(name){
        return name.slice(name.lastIndexOf('@') + 1)
    }

    /**
     * The LV import id
     * @param {string} name a structural type's `name`.
     * @returns {string|null}
     */
    static moduleOfUri(name){
        const index = name.lastIndexOf('@')
        return index > 0 ? name.slice(0, index) : null
    }

    /**
     * Declares the class type for `ctor`. If it's already declared, returns that one and ignores
     * `fields`.
     * @param {Function} ctor
     * @param {Object<string, Type>} [fields]
     * @returns {ObjectType}
     */
    static forClass(ctor, fields = {}){
        const existing = ObjectType.__classTypeCache.get(ctor)
        if (existing)
            return existing
        const type = new ObjectType(ctor, { ...fields })
        ObjectType.__classTypeCache.set(ctor, type)
        return type
    }

    /**
     * Declares `ctor` as a generic class. Generic classes declare themselves in their own module.
     * @param {Function} ctor
     * @param {string[]} names the type parameter names.
     * @param {(...variables: TypeVariable[]) => Object<string, Type>} build returns the fields; it can
     *     refer to the class itself.
     * @returns {ObjectType}
     * @throws when `ctor` is already declared without type parameters, or with a different count.
     */
    static forGenericClass(ctor, names, build){
        const existing = ObjectType.__classTypeCache.get(ctor)
        if (existing){
            if (existing.typeParams.length === 0)
                throw new Error(`${Type.className(ctor)} is already declared without type parameters.`)
            if (existing.typeParams.length !== names.length)
                throw new Error(`${Type.className(ctor)} is already declared with ${existing.typeParams.length} type parameter${existing.typeParams.length === 1 ? '' : 's'}.`)
            return existing
        }
        if (!Array.isArray(names) || names.length === 0)
            throw new Error('A generic definition needs at least one type parameter.')

        const variables = names.map((name) => new TypeVariable(name))
        const type = new ObjectType(ctor, {}, null, variables)
        // Registered before `build` runs, so fields can refer to the class itself.
        ObjectType.__classTypeCache.set(ctor, type)
        try {
            type.fields = build(...variables)
        } catch (error){
            ObjectType.__classTypeCache.delete(ctor)
            throw error
        }
        return type
    }

    /**
     * A structural (interface) type.
     * @param {Object<string, Type>} fields
     * @param {{ name?: string }} [options]
     * @returns {ObjectType}
     */
    static for(fields, { name = null } = {}){
        return new ObjectType(null, { ...fields }, name)
    }

    /**
     * A generic structural type.
     * @param {string[]} names the type parameter names.
     * @param {(...variables: TypeVariable[]) => Object<string, Type>} build returns the fields.
     * @param {{ name?: string }} [options]
     * @returns {ObjectType}
     */
    static forGeneric(names, build, { name = null } = {}){
        if (!Array.isArray(names) || names.length === 0)
            throw new Error('A generic definition needs at least one type parameter.')
        const variables = names.map((typeParam) => new TypeVariable(typeParam))
        return new ObjectType(null, build(...variables), name, variables)
    }

    /**
     * Generic definitions are compared by renaming `other`'s type parameters to this one's, by position.
     */
    equals(other){
        if (this === other)
            return true
        if (!(other instanceof ObjectType))
            return false
        if (this.ctor || other.ctor)
            return !!this.ctor && !!other.ctor && Type.__sameClass(this.ctor, other.ctor)
        if (this.name !== other.name || this.typeParams.length !== other.typeParams.length)
            return false
        const theirs = other.typeParams.length
            ? TypeSpecialization.create(other.typeParams.map((v, index) => [v, this.typeParams[index]])).apply(other)
            : other
        const names = Object.keys(this.fields)
        return names.length === Object.keys(theirs.fields).length
            && names.every((name) => Object.hasOwn(theirs.fields, name) && this.fields[name].equals(theirs.fields[name]))
    }

    /** Class fields are closed declarations, so class types have none. */
    undeclaredVariables(){
        const result = new Set()
        if (this.ctor)
            return result
        for (const type of Object.values(this.fields))
            for (const v of type.undeclaredVariables())
                result.add(v)
        for (const v of this.typeParams)
            result.delete(v)
        return result
    }

    isAssignableTo(target){
        if (super.isAssignableTo(target))
            return true
        if (!(target instanceof ObjectType))
            return false
        if (target.ctor)
            return !!this.ctor && Type.__isSubclass(this.ctor, target.ctor)
        // Structural target: every target field exists here and is assignable.
        for (const [name, type] of Object.entries(target.fields))
            if (!Object.hasOwn(this.fields, name) || !this.fields[name].isAssignableTo(type))
                return false
        return true
    }

    matches(value){
        if (this.ctor)
            return typeof this.ctor === 'function' && value instanceof this.ctor
        if (value === null || (typeof value !== 'object' && typeof value !== 'function'))
            return false
        for (const [name, type] of Object.entries(this.fields))
            if (!type.matches(value[name]))
                return false
        return true
    }

    toString(){
        const typeParams = this.typeParams.length ? `<${this.typeParams.map((v) => v.name).join(', ')}>` : ''
        if (this.ctor)
            return `${Type.className(this.ctor)}${typeParams}`
        const body = Object.entries(this.fields).map(([k, v]) => `${k}:${v.toString()}`).join(', ')
        return `${typeParams}{ ${body} }`
    }

    label(){
        if (this.ctor)
            return this.toString()
        const typeParams = this.typeParams.length ? `<${this.typeParams.map((v) => v.name).join(', ')}>` : ''
        if (this.name !== null)
            return `${ObjectType.nameOfUri(this.name)}${typeParams}`
        const body = Object.entries(this.fields).map(([k, v]) => `${k}:${v.label()}`).join(', ')
        return `${typeParams}{ ${body} }`
    }

    toJSON(){
        const data = { _: 'Object' }
        if (this.ctor)
            data.ctor = Type.classReference(this.ctor)
        if (this.name !== null)
            data.name = this.name
        if (this.typeParams.length)
            data.typeParams = this.typeParams.map((v) => v.name)
        if (!this.ctor || Object.keys(this.fields).length){
            data.fields = {}
            for (const [name, type] of Object.entries(this.fields))
                data.fields[name] = type.toJSON()
        }
        return data
    }

    static fromJSON(data, typeLookup = null, scopes = []){
        const names = data.typeParams ?? []
        // The fields, decoded with `variables` as the innermost scope.
        const fieldsWith = (variables) => {
            let fieldScopes = scopes
            if (variables.length){
                const scope = new Map()
                for (const variable of variables)
                    scope.set(variable.name, variable)
                fieldScopes = [...scopes, scope]
            }
            const fields = {}
            for (const [name, type] of Object.entries(data.fields ?? {}))
                fields[name] = Type.fromJSON(type, typeLookup, fieldScopes)
            return fields
        }

        if (data.ctor){
            if (!(typeLookup instanceof TypeLookup))
                throw new Error(`Type.fromJSON() needs a TypeLookup to resolve class "${data.ctor}".`)
            const ctor = typeLookup.find(data.ctor)
            if (!ctor)
                throw new Error(`Failed to find lookup type "${data.ctor}".`)
            const existing = ObjectType.__classTypeCache.get(ctor)
            if (existing){
                if (existing.typeParams.length !== names.length)
                    throw new Error(`${Type.className(ctor)} takes ${existing.typeParams.length} type parameter${existing.typeParams.length === 1 ? '' : 's'}, got ${names.length}.`)
                return existing
            }
            // A generic class goes through `forGenericClass`, which registers it before its fields are
            // decoded, so they can refer to the class itself.
            return names.length
                ? ObjectType.forGenericClass(ctor, names, (...variables) => fieldsWith(variables))
                : ObjectType.forClass(ctor, fieldsWith([]))
        }

        const typeParams = []
        for (const name of names)
            typeParams.push(new TypeVariable(name))
        return new ObjectType(null, fieldsWith(typeParams), data.name ?? null, typeParams)
    }

    static classReferencesInJSON(data){
        const references = data.ctor ? [data.ctor] : []
        for (const type of Object.values(data.fields ?? {}))
            references.push(...Type.classReferencesInJSON(type))
        return references
    }
}

/**
 * A function signature: `params` and `returnType`. Generic when `typeParams` isn't empty.
 */
export class FunctionType extends Type{

    /** Keeps `params`, `typeParams` and `rest` as given. */
    constructor(returnType, params, typeParams = [], rest = false){
        super()
        this.typeParams = typeParams
        this.params = params
        this.returnType = returnType
        this.rest = rest
    }

    /**
     * @param {Type} returnType
     * @param {...Type} params
     * @returns {FunctionType}
     */
    static for(returnType, ...params){
        return new FunctionType(returnType, params)
    }

    /**
     * Creates a signature whose final array parameter is a rest parameter.
     * @param {Type} returnType
     * @param {...Type} params
     * @returns {FunctionType}
     */
    static forRest(returnType, ...params){
        const last = params.at(-1)
        if (!(last instanceof AppliedType) || !last.head.equals(Type.for(Array)))
            throw new Error('FunctionType.forRest() requires the last parameter to be an Array type.')
        return new FunctionType(returnType, params, [], true)
    }

    /** The element type of the final rest parameter, or `null` when this has no rest parameter. */
    get restElementType(){
        return this.rest ? this.params.at(-1).args[0] : null
    }

    /**
     * A generic function type.
     * @param {string[]} names the type parameter names.
     * @param {(...variables: TypeVariable[]) => FunctionType} build returns the signature, a
     *     non-generic `FunctionType` over the variables.
     * @returns {FunctionType}
     */
    static forGeneric(names, build){
        if (!Array.isArray(names) || names.length === 0)
            throw new Error('A generic definition needs at least one type parameter.')
        const variables = names.map((name) => new TypeVariable(name))
        const signature = build(...variables)
        if (!(signature instanceof FunctionType) || signature.typeParams.length)
            throw new Error('FunctionType.forGeneric() expects the builder to return a non-generic FunctionType.')
        return new FunctionType(signature.returnType, signature.params, variables, signature.rest)
    }

    /**
     * Generic definitions are compared by renaming `other`'s type parameters to this one's, by position.
     */
    equals(other){
        if (this === other)
            return true
        if (!(other instanceof FunctionType)
            || this.typeParams.length !== other.typeParams.length
            || this.params.length !== other.params.length
            || this.rest !== other.rest)
            return false
        const theirs = other.typeParams.length
            ? TypeSpecialization.create(other.typeParams.map((v, index) => [v, this.typeParams[index]])).apply(other)
            : other
        return this.params.every((param, index) => param.equals(theirs.params[index]))
            && this.returnType.equals(theirs.returnType)
    }

    undeclaredVariables(){
        const result = new Set(this.returnType.undeclaredVariables())
        for (const param of this.params)
            for (const v of param.undeclaredVariables())
                result.add(v)
        for (const v of this.typeParams)
            result.delete(v)
        return result
    }

    isAssignableTo(target){
        if (super.isAssignableTo(target))
            return true
        if (!(target instanceof FunctionType)
            || this.params.length !== target.params.length
            || this.rest !== target.rest)
            return false
        return this.params.every((param, index) => target.params[index].isAssignableTo(param))
            && this.returnType.isAssignableTo(target.returnType)
    }

    /** Signatures can't be checked at runtime, so any function matches. */
    matches(value){ return typeof value === 'function' }

    toString(){
        const typeParams = this.typeParams.length ? `<${this.typeParams.map((v) => v.name).join(', ')}>` : ''
        const ps = this.params.map((p, index) => `${this.rest && index === this.params.length - 1 ? '...' : ''}${p.toString()}`).join(', ')
        return `${typeParams}(${ps}) => ${this.returnType.toString()}`
    }

    label(){
        const typeParams = this.typeParams.length ? `<${this.typeParams.map((v) => v.name).join(', ')}>` : ''
        const ps = this.params.map((p, index) => `${this.rest && index === this.params.length - 1 ? '...' : ''}${p.label()}`).join(', ')
        return `${typeParams}(${ps}) => ${this.returnType.label()}`
    }

    toJSON(){
        const data = { _: 'Function' }
        if (this.typeParams.length)
            data.typeParams = this.typeParams.map((v) => v.name)
        if (this.rest)
            data.rest = true
        data.params = this.params.map((type) => type.toJSON())
        data.return = this.returnType.toJSON()
        return data
    }

    static fromJSON(data, typeLookup = null, scopes = []){
        const typeParams = []
        let signatureScopes = scopes
        if (data.typeParams?.length){
            const scope = new Map()
            for (const name of data.typeParams){
                const variable = new TypeVariable(name)
                typeParams.push(variable)
                scope.set(name, variable)
            }
            signatureScopes = [...scopes, scope]
        }
        const params = []
        for (const type of data.params ?? [])
            params.push(Type.fromJSON(type, typeLookup, signatureScopes))
        return new FunctionType(Type.fromJSON(data.return, typeLookup, signatureScopes), params, typeParams, data.rest === true)
    }

    static classReferencesInJSON(data){
        const references = []
        for (const type of data.params ?? [])
            references.push(...Type.classReferencesInJSON(type))
        references.push(...Type.classReferencesInJSON(data.return))
        return references
    }
}

/**
 * A use of a generic definition (`head`) with type arguments (`args`), such as `Array<number>`.
 */
export class AppliedType extends Type{
    /** Keeps `args` as given. */
    constructor(head, args){
        super()
        this.head = head
        this.args = args
    }

    /**
     * A use of a generic: `AppliedType.for(Array, Type.number)` is `Array<number>`.
     * @param {Function | ObjectType | FunctionType} head a generic class's constructor, or a generic
     *     definition.
     * @param {...Type} args one per type parameter.
     * @returns {AppliedType}
     * @throws when the head isn't generic or the arity is wrong.
     */
    static for(head, ...args){
        if (!(head instanceof Type)){
            const declared = typeof head === 'function' || (head && typeof head === 'object') ? ObjectType.__classTypeCache.get(head) : null
            if (!declared)
                throw new Error(`${head?.name ?? String(head)} is not generic.`)
            head = declared
        }
        if (!(head instanceof ObjectType || head instanceof FunctionType) || head.typeParams.length === 0)
            throw new Error(`${head.label()} is not generic.`)
        if (args.length !== head.typeParams.length)
            throw new Error(`${head.label().replace(/<.*$/, '')} takes ${head.typeParams.length} type parameter${head.typeParams.length === 1 ? '' : 's'}, got ${args.length}.`)
        if (!args.every((arg) => arg instanceof Type))
            throw new TypeError('AppliedType.for() expects Type arguments.')
        return new AppliedType(head, args)
    }

    /**
     * The head's fields with the args substituted in. Not cached.
     * @returns {Object<string, Type>}
     */
    fields(){
        const spec = TypeSpecialization.create(this.head.typeParams.map((v, index) => [v, this.args[index]]))
        const fields = {}
        for (const [name, type] of Object.entries(this.head.fields ?? {}))
            fields[name] = spec.apply(type)
        return fields
    }

    equals(other){
        if (this === other)
            return true
        return other instanceof AppliedType
            && this.head.equals(other.head)
            && this.args.length === other.args.length
            && this.args.every((arg, index) => arg.equals(other.args[index]))
    }


    undeclaredVariables(){
        const result = new Set(this.head.undeclaredVariables())
        for (const arg of this.args)
            for (const v of arg.undeclaredVariables())
                result.add(v)
        return result
    }

    isAssignableTo(target){
        if (super.isAssignableTo(target))
            return true
        if (target instanceof AppliedType)
            return this.head.equals(target.head) && this.args.every((arg, index) => arg.isAssignableTo(target.args[index]))
        if (!(target instanceof ObjectType))
            return false
        if (target.ctor)
            return !!this.head.ctor && Type.__isSubclass(this.head.ctor, target.ctor)
        // Structural target: compare through the substituted fields.
        return this.head instanceof ObjectType && new ObjectType(null, this.fields()).isAssignableTo(target)
    }

    /**
     * A class head checks `instanceof` only: the contents of a generic class (including `Array`,
     * `Set` and `Map` elements) aren't checked against the args. A structural head checks the
     * substituted fields.
     */
    matches(value){
        if (this.head instanceof FunctionType)
            return typeof value === 'function'
        if (!this.head.ctor)
            return new ObjectType(null, this.fields()).matches(value)
        return this.head.matches(value)
    }

    toString(){
        const head = this.head.ctor
            ? Type.className(this.head.ctor)
            : this.head.name ? ObjectType.nameOfUri(this.head.name) : `(${this.head.toString()})`
        return `${head}<${this.args.map((a) => a.toString()).join(',')}>`
    }

    label(){
        const head = this.head.ctor
            ? Type.className(this.head.ctor)
            : this.head.name ? ObjectType.nameOfUri(this.head.name) : `(${this.head.label()})`
        return `${head}<${this.args.map((a) => a.label()).join(',')}>`
    }

    toJSON(){
        return {
            _: 'Applied',
            head: this.head.ctor ? Type.classReference(this.head.ctor) : this.head.toJSON(),
            args: this.args.map((type) => type.toJSON())
        }
    }

    static fromJSON(data, typeLookup = null, scopes = []){
        const args = (data.args ?? []).map((type) => Type.fromJSON(type, typeLookup, scopes))
        if (typeof data.head !== 'string')
            return AppliedType.for(Type.fromJSON(data.head, typeLookup, scopes), ...args)

        if (!(typeLookup instanceof TypeLookup))
            throw new Error(`Type.fromJSON() needs a TypeLookup to resolve class "${data.head}".`)
        const ctor = typeLookup.find(data.head)
        if (!ctor)
            throw new Error(`Failed to find lookup type "${data.head}".`)
        if (!ObjectType.__classTypeCache.has(ctor)){
            // Placeholder classes are declared on first use, with the arity they're used with.
            const names = args.length === 1 ? ['T'] : args.map((_, index) => `T${index + 1}`)
            ObjectType.forGenericClass(ctor, names, () => ({}))
        }
        return AppliedType.for(ctor, ...args)
    }

    static classReferencesInJSON(data){
        const references = typeof data.head === 'string' ? [data.head] : Type.classReferencesInJSON(data.head)
        for (const type of data.args ?? [])
            references.push(...Type.classReferencesInJSON(type))
        return references
    }
}

/**
 * Thrown by `TypeSpecialization.infer` and `merge` when a variable would be bound to two incompatible
 * types. `specialization` holds the bindings kept, and `conflicts` lists each
 * `{ variable, existing, actual }`.
 */
export class TypeSpecializationConflictError extends Error{
    constructor(message, { specialization = null, conflicts = [] } = {}){
        super(message)
        this.name           = 'TypeSpecializationConflictError'
        this.specialization = specialization
        this.conflicts      = conflicts
    }
}

/**
 * An immutable map from `TypeVariable` to `Type`.
 */
export class TypeSpecialization{
    constructor(entries){
        this._entries = new Map(entries)
    }

    /**
     * @param {Array<[TypeVariable, Type]>} [entries]
     * @returns {TypeSpecialization}
     */
    static create(entries = []){
        for (const [variable, type] of entries){
            if (!(variable instanceof TypeVariable))
                throw new TypeError('TypeSpecialization entries are keyed by TypeVariable.')
            if (!(type instanceof Type))
                throw new TypeError(`TypeSpecialization binds ${variable.name} to a non-Type value.`)
        }
        return new TypeSpecialization(entries)
    }

    get size(){ return this._entries.size }
    get isEmpty(){ return this._entries.size === 0 }

    has(variable){ return this._entries.has(variable) }
    get(variable){ return this._entries.get(variable) ?? null }
    variables(){ return [...this._entries.keys()] }
    entries(){ return [...this._entries.entries()] }

    with(variable, type){
        return TypeSpecialization.create([...this._entries, [variable, type]])
    }

    /**
     * Combines two specializations. A variable bound in both keeps this one's binding when the other's
     * is assignable to it.
     * @param {TypeSpecialization} other
     * @returns {TypeSpecialization}
     * @throws {TypeSpecializationConflictError} when a binding conflicts.
     */
    merge(other){
        if (!(other instanceof TypeSpecialization))
            throw new TypeError('TypeSpecialization.merge(other) expects a TypeSpecialization.')
        if (other.isEmpty) return this
        if (this.isEmpty) return other

        const entries = new Map(this._entries)
        const conflicts = []
        for (const [variable, actual] of other.entries()){
            const existing = entries.get(variable)
            if (!existing)
                entries.set(variable, actual)
            else if (actual === Type.any)
                entries.set(variable, actual)
            else if (existing !== Type.any && !actual.isAssignableTo(existing))
                conflicts.push({ variable, existing, actual })
        }

        const merged = TypeSpecialization.create(entries)
        if (conflicts.length){
            const conflict = conflicts[0]
            throw new TypeSpecializationConflictError(
                `Type variable ${conflict.variable.name} is already bound to ${conflict.existing.toString()}; cannot also bind ${conflict.actual.toString()}.`,
                { specialization: merged, conflicts }
            )
        }
        return merged
    }

    /**
     * `type` with the bound variables replaced. A generic definition drops the type parameters this
     * binds. Check `undeclaredVariables()` on the result for leftovers.
     * @param {Type} type
     * @returns {Type} `type` itself when nothing changed.
     */
    apply(type){
        if (this.isEmpty)
            return type
        if (type instanceof TypeVariable)
            return this.get(type) ?? type
        if (type instanceof FunctionType){
            const returnType = this.apply(type.returnType)
            const params = type.params.map((param) => this.apply(param))
            const typeParams = type.typeParams.filter((v) => !this.has(v))
            if (typeParams.length === type.typeParams.length
                && returnType === type.returnType
                && params.every((param, index) => param === type.params[index]))
                return type
            return new FunctionType(returnType, params, typeParams, type.rest)
        }
        if (type instanceof AppliedType){
            const head = this.apply(type.head)
            const args = type.args.map((arg) => this.apply(arg))
            if (head === type.head && args.every((arg, index) => arg === type.args[index]))
                return type
            return new AppliedType(head, args)
        }
        if (type instanceof ObjectType && !type.ctor){
            const fields = {}
            let changed = false
            for (const [name, fieldType] of Object.entries(type.fields)){
                fields[name] = this.apply(fieldType)
                changed ||= fields[name] !== fieldType
            }
            const typeParams = type.typeParams.filter((v) => !this.has(v))
            if (!changed && typeParams.length === type.typeParams.length)
                return type
            return new ObjectType(null, fields, type.name, typeParams)
        }
        // Primitives, and class types: their fields are closed declarations.
        return type
    }

    /**
     * Binds the variables in `declared` by walking it together with `actual` (§4).
     * @param {Type} declared
     * @param {Type} actual
     * @returns {TypeSpecialization}
     * @throws {TypeSpecializationConflictError} when a variable would be bound to two incompatible types.
     */
    static infer(declared, actual){
        const { bindings, conflicts } = TypeSpecialization.__inferRecurse(declared, actual)
        const specialization = TypeSpecialization.create(bindings)
        if (conflicts.length){
            const conflict = conflicts[0]
            throw new TypeSpecializationConflictError(
                `Type variable ${conflict.variable.name} is already bound to ${conflict.existing.toString()}; cannot also bind ${conflict.actual.toString()}.`,
                { specialization, conflicts }
            )
        }
        return specialization
    }

    /**
     * The recursive step of `infer`: binds each variable in `declared` to the type at the same spot in
     * `actual`. It recurses into the parts that match (same-head applied types, functions with the
     * same arity, and the fields a structural type shares with `actual`) and merges what they bind:
     * a variable bound twice keeps its first binding when the second is assignable to it; `any` wins
     * in either order, and incompatible concrete bindings record a conflict.
     * @param {Type} declared
     * @param {Type} actual
     * @returns {{ bindings: Map<TypeVariable, Type>,
     *     conflicts: Array<{ variable: TypeVariable, existing: Type, actual: Type }> }}
     */
    static __inferRecurse(declared, actual){
        if (declared instanceof TypeVariable){
            const unknown = actual.undeclaredVariables().size > 0
            return { bindings: new Map(unknown ? [] : [[declared, actual]]), conflicts: [] }
        }

        const parts = []
        if (declared instanceof AppliedType){
            if (actual instanceof AppliedType && declared.head.equals(actual.head))
                for (let i = 0; i < declared.args.length; ++i)
                    parts.push([declared.args[i], actual.args[i]])
        } else if (declared instanceof FunctionType){
            if (actual instanceof FunctionType
                && actual.params.length === declared.params.length
                && actual.rest === declared.rest){
                for (let i = 0; i < declared.params.length; ++i)
                    parts.push([declared.params[i], actual.params[i]])
                parts.push([declared.returnType, actual.returnType])
            }
        } else if (declared instanceof ObjectType && !declared.ctor){
            const fields = actual instanceof ObjectType
                ? actual.fields
                : actual instanceof AppliedType && actual.head instanceof ObjectType ? actual.fields() : null
            if (fields)
                for (const [name, type] of Object.entries(declared.fields))
                    if (Object.hasOwn(fields, name))
                        parts.push([type, fields[name]])
        }

        const bindings = new Map()
        const conflicts = []
        for (const [declaredPart, actualPart] of parts){
            const part = TypeSpecialization.__inferRecurse(declaredPart, actualPart)
            conflicts.push(...part.conflicts)
            for (const [variable, type] of part.bindings){
                const existing = bindings.get(variable)
                if (!existing)
                    bindings.set(variable, type)
                else if (type === Type.any)
                    bindings.set(variable, type)
                else if (existing !== Type.any && !type.isAssignableTo(existing))
                    conflicts.push({ variable, existing, actual: type })
            }
        }
        return { bindings, conflicts }
    }
}

export class TypeLookup{

    static builtins = [Array, Map, Set, Promise, Error, Date]

    static builtinGenerics = [[Array, ['T']], [Set, ['T']], [Map, ['K', 'V']], [Promise, ['T']]]

    constructor(types){
        if (!Array.isArray(types)) {
            throw new Error('TypeLookup() expects an array of types.')
        }
        this._data = types
    }

    find(typeName){
        return this._data.find(t => Type.classReference(t) === typeName)
            ?? TypeLookup.builtins.find(ctor => ctor.name === typeName)
    }

    static fromArray(list){
        return new TypeLookup(list)
    }
}

for (const [ctor, names] of TypeLookup.builtinGenerics)
    ObjectType.forGenericClass(ctor, names, () => ({}))
