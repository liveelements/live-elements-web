import { createRequire } from 'node:module'
import path from 'node:path'

export class TypeResolver {
    static __ts = null
    static __defaultCompilerOptions = null

    // Loaded on the first request, and synchronously: the compiler calls `resolveTypes` through N-API.
    static ts() {
        if (TypeResolver.__ts === null) {
            TypeResolver.__ts = createRequire(import.meta.url)('typescript')
        }
        return TypeResolver.__ts
    }

    static get defaultCompilerOptions() {
        if (TypeResolver.__defaultCompilerOptions === null) {
            const ts = TypeResolver.ts()
            TypeResolver.__defaultCompilerOptions = {
                allowJs: true,
                checkJs: false,
                strict: true,
                target: ts.ScriptTarget.ESNext,
                module: ts.ModuleKind.NodeNext,
                moduleResolution: ts.ModuleResolutionKind.NodeNext,
                lib: ['lib.esnext.d.ts'],
                noEmit: true,
                skipLibCheck: true,
                types: [],
            }
        }
        return TypeResolver.__defaultCompilerOptions
    }

    constructor(settings = {}) {
        this.strictDiagnostics = settings.strictDiagnostics ?? true
        this.__compilerOptions = settings.compilerOptions
    }

    get compilerOptions() {
        return { ...TypeResolver.defaultCompilerOptions, ...this.__compilerOptions }
    }

    static create(settings = {}) {
        return new TypeResolver(settings)
    }

    run(requests = []) {
        if (requests.length === 0) {
            return []
        }

        const ts = TypeResolver.ts()
        const memoryFileMap = new Map()
        const requestSourcePaths = new Set()
        for (const request of requests) {
            const sourcePath = path.resolve(request.sourcePath)
            requestSourcePaths.add(sourcePath)
            if (request.sourceText) {
                memoryFileMap.set(sourcePath, request.sourceText)
            }
        }

        const options = this.compilerOptions
        const host = TypeResolver.createCompilerHost(options, memoryFileMap)
        const program = ts.createProgram({ rootNames: Array.from(requestSourcePaths), options, host })
        const checker = program.getTypeChecker()
        const diagnosticsBySourcePath = new Map()
        const unmatchedDiagnostics = []

        if (this.strictDiagnostics) {
            for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
                const sourcePath = diagnostic.file?.fileName ? path.resolve(diagnostic.file.fileName) : null
                if (sourcePath === null || !requestSourcePaths.has(sourcePath)) {
                    unmatchedDiagnostics.push(diagnostic)
                    continue
                }

                const bucket = diagnosticsBySourcePath.get(sourcePath) ?? []
                bucket.push(TypeResolver.toContractDiagnostic(diagnostic))
                diagnosticsBySourcePath.set(sourcePath, bucket)
            }
        }

        if (unmatchedDiagnostics.length > 0) {
            throw new Error(ts.formatDiagnosticsWithColorAndContext(unmatchedDiagnostics, {
                getCanonicalFileName: (fileName) => fileName,
                getCurrentDirectory: () => process.cwd(),
                getNewLine: () => '\n',
            }))
        }

        return requests.map((request) => {
            const requestDiagnostics = diagnosticsBySourcePath.get(path.resolve(request.sourcePath))
            if (requestDiagnostics?.some((diagnostic) => diagnostic.severity === 'error')) {
                return {
                    requestId: request.requestId,
                    diagnostics: requestDiagnostics,
                }
            }

            return TypeResolver.resolveRequest(program, checker, request)
        })
    }

    static resolveRequest(program, checker, request) {
        const ts = TypeResolver.ts()
        const sourceFile = program.getSourceFile(path.resolve(request.sourcePath))
        if (!sourceFile) {
            throw new Error(`resolveTypes: Program missing source file ${request.sourcePath}`)
        }

        const declaration = TypeResolver.findFunctionDeclaration(sourceFile, request.functionName)
        if (!declaration) {
            throw new Error(
                `resolveTypes: Missing function "${request.functionName}" in ${request.sourcePath}`
            )
        }

        const typeImports = new Set(['FunctionType'])
        const signature = checker.getSignaturesOfType(
            checker.getTypeAtLocation(declaration),
            ts.SignatureKind.Call
        )[0]

        if (!signature) {
            throw new Error(
                `resolveTypes: Function "${request.functionName}" in ${request.sourcePath} has no call signature`
            )
        }

        const declaredReturnType = checker.getReturnTypeOfSignature(signature)
        if (
            (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Async) !== 0
            && declaredReturnType.getSymbol()?.getName() !== 'Promise'
        ) {
            throw new Error(
                `Async function "${request.functionName}" in ${request.sourcePath} must declare a Promise return type, `
                + `not "${checker.typeToString(declaredReturnType)}".`
            )
        }

        // Type parameters of the declaration being resolved, by symbol. They're emitted as the
        // `$<name>` arguments of a `FunctionType.forGeneric` builder.
        const typeParams = TypeResolver.typeParamScope(declaration, checker)
        const context = {
            checker,
            sourcePath: path.resolve(request.sourcePath),
            functionName: request.functionName,
            typeImports,
            // What's open on the current path, by symbol: type parameters map to their name, and named
            // interfaces and aliases map to null.
            scope: typeParams,
        }
        const returnType = TypeResolver.typeToRuntimeExpr(checker.getReturnTypeOfSignature(signature), context)
        const params = signature.getParameters().map((param) => {
            const paramType = checker.getTypeOfSymbolAtLocation(param, declaration)
            return TypeResolver.typeToRuntimeExpr(paramType, context)
        })
        const typeParameterNames = [...typeParams.values()]
        const restDeclaration = signature.getParameters().at(-1)?.valueDeclaration
        const isRest = !!restDeclaration?.dotDotDotToken
        if (isRest) {
            const restType = checker.getTypeOfSymbolAtLocation(signature.getParameters().at(-1), restDeclaration)
            if (!checker.isArrayType(restType)) {
                throw new Error(
                    `Rest parameter ${JSON.stringify(signature.getParameters().at(-1).getName())} of ${JSON.stringify(request.functionName)} in ${request.sourcePath} must be an array, not ${JSON.stringify(checker.typeToString(restType))}.`
                )
            }
        }
        const signatureExpr = `${isRest ? 'FunctionType.forRest' : 'FunctionType.for'}(${returnType}${params.length ? `, ${params.join(', ')}` : ''})`

        return {
            requestId: request.requestId,
            typeExpression: typeParameterNames.length
                ? `FunctionType.forGeneric([${typeParameterNames.map((name) => JSON.stringify(name)).join(', ')}], (${typeParameterNames.map((name) => `$${name}`).join(', ')}) => ${signatureExpr})`
                : signatureExpr,
            typeImports: [...typeImports].sort(),
        }
    }

    static toContractDiagnostic(diagnostic) {
        const ts = TypeResolver.ts()
        return {
            severity: diagnostic.category === ts.DiagnosticCategory.Warning ? 'warning' : 'error',
            code: diagnostic.code === 2304 ? 'unresolved-identifier' : `ts${diagnostic.code}`,
            message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
        }
    }

    static createCompilerHost(options, memoryFileMap) {
        const ts = TypeResolver.ts()
        const host = ts.createCompilerHost(options, true)
        const originalFileExists = host.fileExists?.bind(host)
        const originalReadFile = host.readFile?.bind(host)
        const originalGetSourceFile = host.getSourceFile?.bind(host)

        host.fileExists = (fileName) => {
            const normalizedFileName = path.resolve(fileName)
            if (memoryFileMap.has(normalizedFileName)) {
                return true
            }
            return originalFileExists ? originalFileExists(fileName) : false
        }

        host.readFile = (fileName) => {
            const normalizedFileName = path.resolve(fileName)
            if (memoryFileMap.has(normalizedFileName)) {
                return memoryFileMap.get(normalizedFileName)
            }
            return originalReadFile ? originalReadFile(fileName) : undefined
        }

        host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
            const normalizedFileName = path.resolve(fileName)
            if (memoryFileMap.has(normalizedFileName)) {
                return ts.createSourceFile(
                    fileName,
                    memoryFileMap.get(normalizedFileName),
                    languageVersion,
                    true,
                    ts.getScriptKindFromFileName(fileName)
                )
            }

            return originalGetSourceFile
                ? originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
                : undefined
        }

        return host
    }

    static findFunctionDeclaration(sourceFile, functionName) {
        const ts = TypeResolver.ts()
        let declaration = null

        const visit = (node) => {
            if (!declaration && ts.isFunctionDeclaration(node) && node.name?.text === functionName) {
                declaration = node
            }
            ts.forEachChild(node, visit)
        }

        visit(sourceFile)

        return declaration
    }

    /**
     * The LV module of a declaration: the string literal type of the top-level `__lvmodule__` alias in its file.
     * @param {ts.Declaration} declaration
     * @returns {string|null} null for a file with no such alias, or when the alias isn't a string literal type.
     */
    static declarationModule(declaration) {
        const ts = TypeResolver.ts()
        for (const statement of declaration.getSourceFile().statements) {
            if (ts.isTypeAliasDeclaration(statement) && statement.name.text === '__lvmodule__') {
                return ts.isLiteralTypeNode(statement.type) && ts.isStringLiteral(statement.type.literal)
                    ? statement.type.literal.text
                    : null
            }
        }
        return null
    }

    /**
     * The name of a type declared by `declaration`: `<module>@<name>`, or just `name` when its file has no `__lvmodule__`.
     * @param {ts.Declaration} declaration
     * @param {string} name
     * @returns {string}
     */
    static declarationUri(declaration, name) {
        const module = TypeResolver.declarationModule(declaration)
        return module === null ? name : `${module}@${name}`
    }

    static typeParamScope(declaration, checker) {
        return new Map((declaration.typeParameters ?? []).map((tp) => [
            checker.getSymbolAtLocation(tp.name),
            tp.name.text,
        ]))
    }

    /**
     * The declaration of a use of a generic interface or type literal alias, the kinds that have no runtime
     * value to apply. Null for any other type.
     */
    static genericDeclaration(type, symbol) {
        const ts = TypeResolver.ts()
        if (type.aliasSymbol && type.aliasTypeArguments?.length) {
            const alias = type.aliasSymbol.declarations?.find((declaration) =>
                ts.isTypeAliasDeclaration(declaration) && ts.isTypeLiteralNode(declaration.type)
            )
            if (alias) {
                return alias
            }
        }
        if (symbol && (symbol.flags & ts.SymbolFlags.Interface) !== 0 && (symbol.flags & ts.SymbolFlags.Value) === 0) {
            return symbol.declarations?.find((declaration) =>
                ts.isInterfaceDeclaration(declaration) && declaration.typeParameters?.length
            ) ?? null
        }
        return null
    }

    /** A context for what's inside the named type `symbol`, with its `typeParams` open, or a throw when `symbol` is already on the path. */
    static enterNamedType(type, symbol, context, typeParams = []) {
        const { checker, sourcePath, functionName, scope } = context
        if (scope.has(symbol)) {
            throw new Error(
                `Cannot resolve type "${checker.typeToString(type)}" for ${functionName} in ${sourcePath} - not representable in types.mjs (recursive interface)`
            )
        }
        return { ...context, scope: new Map([...scope, [symbol, null], ...typeParams]) }
    }

    static fieldsToRuntimeExpr(properties, context) {
        const { checker } = context
        return properties.map((property) => {
            const declaration = property.valueDeclaration ?? property.declarations?.[0]
            const propertyType = checker.getTypeOfSymbolAtLocation(property, declaration)
            return `${JSON.stringify(property.getName())}: ${TypeResolver.typeToRuntimeExpr(propertyType, context)}`
        })
    }

    /**
     * `AppliedType.for(ObjectType.forGeneric(…), …args)` for a use of a generic interface or alias. The head comes
     * from the declaration. The args resolve outside its builder, in the scope of the use.
     */
    static genericUseToRuntimeExpr(type, symbol, declaration, context) {
        const { checker, typeImports } = context
        const typeParams = TypeResolver.typeParamScope(declaration, checker)
        const names = [...typeParams.values()]
        const headContext = TypeResolver.enterNamedType(type, symbol, context, typeParams)
        const fields = TypeResolver.fieldsToRuntimeExpr(
            checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol)),
            headContext
        )
        // `getTypeArguments` can add a `this` argument.
        const typeArguments = (type.aliasSymbol === symbol ? type.aliasTypeArguments : checker.getTypeArguments(type))
            .slice(0, names.length)
        const args = typeArguments.map((typeArgument) => TypeResolver.typeToRuntimeExpr(typeArgument, context))
        const name = JSON.stringify(TypeResolver.declarationUri(declaration, symbol.getName()))

        typeImports.add('AppliedType')
        typeImports.add('ObjectType')
        return `AppliedType.for(ObjectType.forGeneric([${names.map((n) => JSON.stringify(n)).join(', ')}], (${names.map((n) => `$${n}`).join(', ')}) => ({ ${fields.join(', ')} }), { name: ${name} }), ${args.join(', ')})`
    }

    static typeToRuntimeExpr(type, context) {
        const ts = TypeResolver.ts()
        const { checker, sourcePath, functionName, typeImports } = context

        if (type.flags & ts.TypeFlags.Any) {
            if (type.intrinsicName === 'error') {
                throw new Error(
                    `Cannot resolve type "${checker.typeToString(type)}" for ${functionName} in ${sourcePath} - unresolved or error type (e.g. type arguments applied to a non-generic type)`
                )
            }
            typeImports.add('Type')
            return 'Type.any'
        }
        if (type.flags & ts.TypeFlags.Unknown) {
            typeImports.add('Type')
            return 'Type.any'
        }
        if (type.flags & ts.TypeFlags.Number) {
            typeImports.add('Type')
            return 'Type.number'
        }
        if (type.flags & ts.TypeFlags.String) {
            typeImports.add('Type')
            return 'Type.string'
        }
        if (type.flags & ts.TypeFlags.Boolean) {
            typeImports.add('Type')
            return 'Type.boolean'
        }
        if (type.flags & ts.TypeFlags.BigInt) {
            typeImports.add('Type')
            return 'Type.bigint'
        }
        if (type.flags & ts.TypeFlags.ESSymbol) {
            typeImports.add('Type')
            return 'Type.symbol'
        }
        if (type.flags & ts.TypeFlags.Undefined) {
            typeImports.add('Type')
            return 'Type.undefined'
        }
        if (type.flags & ts.TypeFlags.Void) {
            typeImports.add('Type')
            return 'Type.undefined'
        }
        if (type.flags & ts.TypeFlags.Null) {
            typeImports.add('Type')
            return 'Type.null'
        }

        if (type.isLiteral()) {
            return TypeResolver.typeToRuntimeExpr(checker.getBaseTypeOfLiteralType(type), context)
        }

        if (checker.isArrayType(type)) {
            const [elementType] = checker.getTypeArguments(type)
            if (!elementType) {
                throw new Error(
                    `Cannot resolve type "${checker.typeToString(type)}" for ${functionName} in ${sourcePath} - not representable in types.mjs`
                )
            }

            typeImports.add('AppliedType')
            return `AppliedType.for(Array, ${TypeResolver.typeToRuntimeExpr(elementType, context)})`
        }

        if (type.flags & ts.TypeFlags.Union) {
            throw new Error(
                `Cannot resolve type "${checker.typeToString(type)}" for ${functionName} in ${sourcePath} - not representable in types.mjs`
            )
        }

        if (type.flags & ts.TypeFlags.Intersection) {
            throw new Error(
                `Cannot resolve type "${checker.typeToString(type)}" for ${functionName} in ${sourcePath} - not representable in types.mjs`
            )
        }

        if (type.flags & ts.TypeFlags.TypeParameter) {
            const name = context.scope.get(type.symbol)
            if (name === undefined || name === null) {
                throw new Error(
                    `Cannot resolve type "${checker.typeToString(type)}" for ${functionName} in ${sourcePath} - not representable in types.mjs (type parameter isn't declared by ${functionName})`
                )
            }
            return `$${name}`
        }

        const callSignatures = type.getCallSignatures()
        if (callSignatures.length > 0) {
            const signature = callSignatures[0]
            const returnType = TypeResolver.typeToRuntimeExpr(checker.getReturnTypeOfSignature(signature), context)
            const params = signature.getParameters().map((param) => {
                const declaration = param.valueDeclaration ?? param.declarations?.[0]
                return TypeResolver.typeToRuntimeExpr(checker.getTypeOfSymbolAtLocation(param, declaration), context)
            })
            const restParam = signature.getParameters().at(-1)
            const restDeclaration = restParam?.valueDeclaration
            const isRest = !!restDeclaration?.dotDotDotToken
            if (isRest) {
                const restType = checker.getTypeOfSymbolAtLocation(restParam, restDeclaration)
                if (!checker.isArrayType(restType)) {
                    throw new Error(
                        `Rest parameter ${JSON.stringify(restParam.getName())} of ${JSON.stringify(functionName)} in ${sourcePath} must be an array, not ${JSON.stringify(checker.typeToString(restType))}.`
                    )
                }
            }
            typeImports.add('FunctionType')
            return `${isRest ? 'FunctionType.forRest' : 'FunctionType.for'}(${returnType}${params.length ? `, ${params.join(', ')}` : ''})`
        }

        const symbol = type.getSymbol() ?? type.aliasSymbol
        const typeArguments = checker.getTypeArguments(type)

        const genericDeclaration = TypeResolver.genericDeclaration(type, symbol)
        if (genericDeclaration) {
            return TypeResolver.genericUseToRuntimeExpr(
                type,
                ts.isTypeAliasDeclaration(genericDeclaration) ? type.aliasSymbol : symbol,
                genericDeclaration,
                context
            )
        }

        if (symbol && typeArguments.length > 0) {
            if ((symbol.flags & ts.SymbolFlags.Value) === 0) {
                throw new Error(
                    `Cannot resolve type "${checker.typeToString(type)}" for ${functionName} in ${sourcePath} - not representable in types.mjs`
                )
            }

            typeImports.add('AppliedType')
            return `AppliedType.for(${symbol.getName()}, ${typeArguments
                .map((typeArgument) => TypeResolver.typeToRuntimeExpr(typeArgument, context))
                .join(', ')})`
        }

        if (symbol && (symbol.flags & ts.SymbolFlags.Value) !== 0) {
            typeImports.add('Type')
            return `Type.for(${symbol.getName()})`
        }

        const properties = type.getProperties()
        if (properties) {
            const named = type.aliasSymbol
                ?? ((symbol?.flags & ts.SymbolFlags.Interface) !== 0 ? symbol : null)
            const fieldsContext = named ? TypeResolver.enterNamedType(type, named, context) : context
            const fields = TypeResolver.fieldsToRuntimeExpr(properties, fieldsContext)

            typeImports.add('ObjectType')
            const name = named ? TypeResolver.declarationUri(named.declarations[0], named.getName()) : null
            const options = name ? `, { name: ${JSON.stringify(name)} }` : ''
            return `ObjectType.for({ ${fields.join(', ')} }${options})`
        }

        throw new Error(
            `Cannot resolve type "${checker.typeToString(type)}" for ${functionName} in ${sourcePath} - not representable in types.mjs`
        )
    }
}

export function resolveTypes(requests, opts = {}) {
    return TypeResolver.create({
        strictDiagnostics: opts.strictDiagnostics,
        compilerOptions: opts.compilerOptions,
    }).run(requests)
}
