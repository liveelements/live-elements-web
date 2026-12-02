import path from 'path'
import url from 'url'
import fs from 'fs'
import express from 'express'
import send from 'send'
import { EventEmitter } from 'node:events'

import lvimport from 'live-elements-core/lvimport.mjs'
import LvDOMEmulator from './lvdomemulator.mjs'
import {ClassInfo} from './class-info.mjs'
import StyleContainer from './style-container.mjs'
import ErrorHandler from './error-handler.mjs'
import { Watcher, WatcherGroup } from './watcher.mjs'
import ClientBundler from './bundler/client-bundler.mjs'
import  { ServerBundleSocket} from './server-bundle-socket.mjs'
import log from './server-log.mjs'
import chalk from 'chalk'
import { ServerApiRoute, ServerMiddlewareRoute, ServerViewRoute } from './routes.mjs'
import { VirtualScript } from './scripts.mjs'
import ComponentRegistry from './component-registry.mjs'
import {ScopedAssignmentControl} from '../shared/scoped-assignment-control.mjs'
import {ScopedAssignment} from '../shared/scoped-assignment.mjs'
import ScopedComponentPaths from './scoped-component-paths.mjs'
import {ScopedComponentCollection} from '../shared/scoped-component-collection.mjs'
import BundleData from './bundle-data.mjs'
import PageNotFoundError from './page-not-found-error.mjs'
import { PublicError } from '../shared/errors/public-error.mjs'
import Memory from './memory/memory.mjs'
import StyleChainProcessor from './style-chain-processor.mjs'
import { ImportMap } from './import-map.mjs'

class WebServerInit{

    static async run(){
        const packageDir = path.dirname(WebServer.currentDir())
        ComponentRegistry.add({
            Route: path.join(packageDir, 'router', 'Route.lv'),
            GetRoute: path.join(packageDir, 'router', 'GetRoute.lv'),
            MiddlewareRoute: path.join(packageDir, 'router', 'MiddlewareRoute.lv'),
            PostRoute: path.join(packageDir, 'router', 'PostRoute.lv'),
            ViewRoute: path.join(packageDir, 'router', 'ViewRoute.lv'),
            AssetProviderCollector: path.join(packageDir, 'bundle', 'collectors', 'AssetProviderCollector.lv'),
            PageCollector: path.join(packageDir, 'bundle', 'collectors', 'PageCollector.lv'),
            RouteCollector: path.join(packageDir, 'bundle', 'collectors', 'RouteCollector.lv'),
            ThemeCollector: path.join(packageDir, 'bundle', 'collectors', 'ThemeCollector.lv'),
            StylesheetCollector: path.join(packageDir, 'bundle', 'collectors', 'StylesheetCollector.lv'),
            ScopedStyleCollector: path.join(packageDir, 'bundle', 'collectors', 'ScopedStyleCollector.lv'),
            PageView: path.join(packageDir, 'view', 'PageView.lv')
        })
        await ComponentRegistry.update()
    }
}

class WebServerConfiguration{
    constructor(config){
        this._runMode = config.runMode !== undefined  ? config.runMode : WebServer.RunMode.Development
        this._renderMode = config.renderMode !== undefined ? config.renderMode : this._runMode
        this._watch = config.watch !== undefined ? config.watch : false
        this._port = config.port !== undefined ? config.port : 8080
        this._baseUrl = config.baseUrl !== undefined ? config.baseUrl : '/'
        this._useSocket = config.useSocket !== undefined ? config.useSocket : true
        this._userBundleLookupPath = config.bundleLookupPath !== undefined ? config.bundleLookupPath : undefined
        this._scripstUrl = '/scripts'
        this._stylesUrl = '/styles'
        this._entryScriptName = 'main.bundle.js'
        this._staticFileHeaders = config.staticFileHeaders ? config.staticFileHeaders : { etag: true, lastModified: true, maxAge: 86400 * 1000 }
        this._routePublisher = null
    }

    get runMode(){ return this._runMode }
    get renderMode(){ return this._renderMode }
    get watch(){ return this._watch }
    get port(){ return this._port }
    get baseUrl(){ return this._baseUrl }
    get useSocket(){ return this._useSocket }
    get scriptsUrl(){ return this._scripstUrl }
    get styles(){ return this._styles }
    get entryScriptName(){ return this._entryScriptName }
    get scriptsBaseUrl(){ return this._baseUrl === '/' ? `${this._scripstUrl}/` : `${this._baseUrl}${this._scripstUrl}/` }
    get entryScriptUrl(){ return `${this.scriptsBaseUrl}${this._entryScriptName}` }
    get userBundleLookupPath(){ return this._userBundleLookupPath }
    get socketUrl(){
        const host = this.baseUrl === '/' ? 'localhost' : (new URL(this.baseUrl)).hostname
        return `ws://${host}:${this.port}`
    }

    get staticFileHeaders(){ return this._staticFileHeaders }

    static renderModeFromString(mode){
        if ( mode === 'development' )
            return WebServer.RenderMode.Development
        if ( mode === 'production' )
            return WebServer.RenderMode.Production
        throw new Error(`Unknown render mode (development/production): ${mode}`)
    }
}

export default class WebServer extends EventEmitter{

    constructor(config, bundle){
        super()
        this._config = config
        this._bundle = bundle

        this._bundleLookupPath = config.userBundleLookupPath 
            ? config.userBundleLookupPath 
            : bundle.packagePath

        this._watcher = this._config.watch
            ? Watcher.createFromGroups(['server', 'style', 'client-bundler', 'client-bundler-manual'])
            : null
        
        this._domEmulator = new LvDOMEmulator({beautify: true})

        this._scopedAssignmentControl = new ScopedAssignmentControl()

        this._app = express()
        this._app.use(express.json(bundle.bundle.config && bundle.bundle.config.json ? bundle.bundle.config.json : {} ))

        this._clientBundler = null
        this._pageImportMap = null
        this._serverSocket = null
        if ( this._config.useSocket ){
            this._serverSocket = new ServerBundleSocket(this._app)
            this._serverSocket.onAction('update-use', rootView => this.updateUse(rootView))
        }

        this._assets = null
        this._pages = []
        this._routes = []
        this._themes = []

        this._distPath = path.join(this._bundleLookupPath, 'dist')
        this._cachePath = path.join(this._distPath, 'cache')
    }

    get config(){ return this._config }
    get bundleFile(){ return this._bundle.file }
    get bundleLookupPath(){ return this._bundleLookupPath }
    get clientBundler(){ return this._clientBundler }
    get watcher(){ return this._watcher }
    get app(){ return this._app }

    clientBundling(){ return this._bundle.bundle.config?.clientBundling ?? ClientBundler.Config.Bundling.Inline }

    pageImportMap(){
        if ( !this._pageImportMap ){
            const run = this._clientBundler?.currentRun ?? null
            if ( run?.result ){
                this._pageImportMap = ImportMap.build(
                    run.packageList(), this.config.scriptsBaseUrl, this._clientBundler.config.outputPath
                )
            } else {
                const importMapPath = path.join(this.distPath, 'scripts', ImportMap.OutputFile)
                if ( fs.existsSync(importMapPath) ){
                    this._pageImportMap = ImportMap.fromJSON(JSON.parse(fs.readFileSync(importMapPath, 'utf8')))
                        .withUrlPrefix(this.config.baseUrl)
                } else {
                    if ( this._clientBundler?.config.bundling === ClientBundler.Config.Bundling.ByPackage ){
                        log.w(`No ${ImportMap.OutputFile} in ${path.dirname(importMapPath)}: package specifiers `
                            + 'will not resolve in the browser. Recompile this bundle with the current CLI.')
                    }
                    this._pageImportMap = new ImportMap({}, [])
                }
            }
        }
        return this._pageImportMap
    }

    async routeImportMap(route, req){
        const result = route.before ? await route.before(req) : null
        if ( !result?.importMap )
            return this.pageImportMap()
        return this.pageImportMap().merge(result.importMap.imports)
    }

    get distPath(){ return this._distPath }
    establishedDistPath(){ 
        if ( !fs.existsSync(this._distPath) ){
            fs.mkdirSync(this._distPath)
        }
        return this._distPath
    }

    get cachePath(){ return this._cachePath }
    establishedCachePath(){
        if ( !fs.existsSync(this._cachePath) ){
            fs.mkdirSync(this._cachePath, { recursive: true })
        }
        return this._cachePath
    }

    static currentDir(){ return path.dirname(url.fileURLToPath(import.meta.url)) }

    static urlToFileName(url){
        const cacheUrl = url.startsWith('/') ? url.substr(1) : url
        const fileName = cacheUrl.replaceAll('/', '-').replaceAll('=', '--eq--')
        const fileNameResolve = fileName 
            ? fileName.startsWith('index') ? fileName + '_' : fileName
            : 'index'
        return fileNameResolve + '.html'
    }

    static logWarning(message){
        log.decorated('w', chalk.yellowBright(`WARNING: ${message}`))
        log.colorless('w', `WARNING: ${message}`)
    }

    static logError(message){
        log.decorated('e', chalk.redBright(`ERROR: ${message}`))
        log.colorless('e', `ERROR: ${message}`)
    }

    static assertInit(){
        if ( !ComponentRegistry.Components.Route )
            throw new Error(`ComponentRegistry.Components have not been initialized. Run 'await WebServer.Init.run()' before using WebServer.`)
    }

    static async loadBundleFile(bundlePath){
        let res = await lvimport(bundlePath)
        var keys = Object.keys(res)
        if ( keys.length > 1 ){
            throw new Error("Bundle file should only export a single Bundle object.")
        }
    
        const bundle = res[keys[0]]
        if ( bundle.constructor.name !== 'Bundle' ){
            throw new Error("Bundle file should only export a single Bundle object.")
        }
        return bundle
    }

    static async loadBundle(bundle, config){
        WebServer.assertInit()

        if ( bundle.bundle.load ){
            const loadResult = bundle.bundle.load(config.runMode)
            if ( loadResult instanceof Promise )
                await loadResult
        }

        const webServer = new WebServer(config, bundle)
        if ( webServer._watcher ){
            const files = Watcher.scanPackage(bundle.packagePath, '*.lv')
            webServer._watcher.assignFiles(files, webServer._watcher.findGroup('server'))
        }
        
        const bundleScan = await bundle.scan([
            ComponentRegistry.Components.RouteCollector.create(),
            ComponentRegistry.Components.AssetProviderCollector.create(),
            ComponentRegistry.Components.ScopedStyleCollector.create(),
            ComponentRegistry.Components.StylesheetCollector.create(),
            ComponentRegistry.Components.ThemeCollector.create(),
            ComponentRegistry.Components.PageCollector.create(webServer._domEmulator, webServer._config.entryScriptUrl)
        ])

        webServer._routes = bundleScan.routes
        webServer._assets = bundleScan.assets.data
        webServer._scopedStyles = bundleScan.scopedStyles
        webServer._styles = await StyleContainer.load(bundle.file, bundleScan.styles, webServer.establishedCachePath())
        webServer._pages = bundleScan.pages

        const viewRoutes = webServer._routes.viewRoutes()
        for ( let i = 0; i < viewRoutes.length; ++i ){
            const r = viewRoutes[i]
            if ( r.page ){
                const p = webServer._pages.find( page => page.page === r.page )
                r._pageInfo = p
            } else {
                r._pageInfo = webServer.findPageByOutput('index.html')
            }
        }
        
        webServer._themes = bundleScan.themes
        if ( webServer._themes.length > 1 ){
            webServer._watcher?.close()
            throw new Error(`Theme conflict: Multiple uncorrelated themes (${webServer._themes.length}) found accross the bundle. Create a single theme to extend all of them.`)
        }

        try{ await webServer._styles.addScopedStyles(webServer._scopedStyles, null, webServer._themes) } catch ( e ) { throw e }  

        await webServer.addClientBundler()

        return webServer
    }

    sendFile(req, res, file){
        return send(req, file, this.config.staticFileHeaders ).pipe(res)
    }

    viewLoaderData(view, placement){
        const placements = placement ? placement.map(p => { 
            const placementPath = ComponentRegistry.findComponentPath(p, this.bundleLookupPath)
            return { location: placementPath, name: p.name, url: url.pathToFileURL(placementPath) }
        }) : []

        const viewsc = this._scopedStyles.findScopedComponent(view)
        const viewStyles = this._scopedStyles.componentsForView(viewsc)
        const viewAssignmentStructure = this._scopedAssignmentControl.updateAssignmentStructure(viewStyles, viewsc)
        const viewAssignments = {
            scopedStyles: viewAssignmentStructure,
            scopedStyleLinks: this._scopedAssignmentControl.styleLinks(viewStyles, viewsc),
            scopedStyleAssertionSupport: this._serverSocket && this.config.runMode === WebServer.RunMode.Development
        }

        return {
            name: view.name,
            fileName: view.Meta.sourceFileName,
            path: ComponentRegistry.findComponentPath(view, this.bundleLookupPath),
            placements: placements,
            assignments: viewAssignments
        }
    }

    createViewLoader(view, placement){
        const clientApplicationLoader = 'live-elements-web-server/client/client-application-loader.mjs'
        const clientPageViewLoader = 'live-elements-web-server/client/client-pageview-loader.mjs'
        
        const bundleName = view.name.toLowerCase()
        const viewLoaderData = this.viewLoaderData(view, placement)
        
        const placementSource = '[' + viewLoaderData.placements.map(p => `{ module: import("${p.url}"), name: "${p.name}" }`).join(',') + ']'
        const viewAssignmentsSource = JSON.stringify(viewLoaderData.assignments)
        const viewAssignmentsStyles = viewLoaderData.assignments.scopedStyleLinks

        const isPageView = ClassInfo.extends(view, ComponentRegistry.Components.PageView)
        const clientLoader = isPageView ? clientPageViewLoader : clientApplicationLoader
        const clientLoaderExport = isPageView ? 'ClientPageViewLoader' : 'ClientApplicationLoader'
        const moduleVirtualLoader = path.join(path.dirname(viewLoaderData.path), bundleName + '.loader.mjs')
        const moduleVirtualLoaderContent = [
            `import { ${clientLoaderExport} as Loader } from "${clientLoader}"`,
            `Loader.loadAwaitingModuleAndReport(import("./${viewLoaderData.fileName}"), "${viewLoaderData.name}", ${placementSource}, ${viewAssignmentsSource})`
        ].join('\n')
        return {
            bundleName: bundleName,
            loaderType: clientLoader,
            loaderExport: clientLoaderExport,
            virtualLoader: moduleVirtualLoader,
            virtualLoaderContent: moduleVirtualLoaderContent,
            virtualLoaderPlacementContent: placementSource,
            virtualLoaderViewAssignments: viewAssignmentsSource
        }
    }

    clientBundleSocketLoader(){
        const clientBundleSocket = 'live-elements-web-server/client/client-bundle-socket.mjs'
        
        const clientBundleSocketImporterAbsolute = path.join(
            path.dirname(WebServer.currentDir()), 'client', 'client-bundle-socket.loader.mjs'
        )
        const clientBundleSocketImporterContent = [
            `import {ClientBundleSocket} from "${clientBundleSocket}"`,
            `window.clientBundleSocket = new ClientBundleSocket("${this.config.socketUrl}")`
        ].join('\n')
        return new VirtualScript(clientBundleSocketImporterAbsolute, clientBundleSocketImporterContent)
    }

    async addClientBundler(){
        const views = this._routes.viewRoutes()
        const entries = [], virtualScripts = []
        const bundling = this.clientBundling()
        const bundleConfig = ClientBundler.Config.create({
            outputPath: path.join(this.distPath, 'scripts'),
            workingDir: this.bundleLookupPath,
            sourcemap: this.config.runMode !== WebServer.RunMode.Production,
            virtualScripts,
            format: bundling === ClientBundler.Config.Bundling.ByPackage
                ? ClientBundler.Config.Format.Module
                : ClientBundler.Config.Format.Classic,
            bundling,
            output: this.config.runMode === WebServer.RunMode.Production
                ? ClientBundler.Config.Output.Files
                : ClientBundler.Config.Output.Memory,
            execution: this._watcher
                ? ClientBundler.Config.Execution.Incremental
                : ClientBundler.Config.Execution.Single
        })

        let extraScripts = []
        if ( this._serverSocket ){
            const socketLoader = this.clientBundleSocketLoader()
            extraScripts.push(socketLoader)
            virtualScripts.push(socketLoader)
        }

        for ( let i = 0; i < views.length; ++i ){
            const viewRoute = views[i]
            extraScripts.forEach(script => viewRoute.addScript(script))

            const view = viewRoute.c
            const viewToBundle = view.name.toLowerCase()
            const bundleName = entries.some((entry) => entry.name === viewToBundle) ? viewRoute.urlPathToFileName() : viewToBundle
            
            const renderMode = this.config.renderMode === WebServer.RenderMode.Production ? viewRoute.render : ComponentRegistry.Components.ViewRoute.CSR
            if ( renderMode === ComponentRegistry.Components.ViewRoute.CSR ){
                const viewLoader = this.createViewLoader(view, viewRoute.placement)
                const viewLoaderScript = new VirtualScript(viewLoader.virtualLoader, viewLoader.virtualLoaderContent)
                virtualScripts.push(viewLoaderScript)
                viewRoute.addScript(viewLoaderScript)
            }
            if ( viewRoute.scripts.length ){
                const scriptPaths = viewRoute.scripts.map(script => script.location)
                entries.push(ClientBundler.FileEntry.create(
                    bundleName,
                    scriptPaths,
                    ClientBundler.FileEntry.mergeAsImports(bundleName, scriptPaths)
                ))
                viewRoute.setBundleScript(bundleConfig.bundleFileNameFor(bundleName), bundleConfig.format.entryScriptType)
            }
        }

        this._clientBundler = await ClientBundler.create(
            entries,
            bundleConfig
        )
        this._clientBundler.on('compileReady', () => {
            this._pageImportMap = null
        })
    }

    async updateUse(rootView){
        const rootViewScopedComponents = ScopedComponentCollection.fromJSON(rootView)
        this._scopedStyles = this._scopedStyles.updateWithRaw(rootViewScopedComponents)
        ScopedComponentPaths.resolveRelativePaths(this._scopedStyles, this.bundleLookupPath)
        const viewsc = this._scopedStyles.findScopedComponentByUri(rootView.uri)
        const viewStyles = this._scopedStyles.componentsForView(viewsc)
        const viewAssignmentStructure = this._scopedAssignmentControl.updateAssignmentStructure(viewStyles, viewsc)
        const viewAssignemntsToSend = {
            scopedStyles: viewAssignmentStructure,
            scopedStyleLinks: this._scopedAssignmentControl.styleLinks(this._scopedStyles)
        }

        try{ await this._styles.addScopedStyles(this._scopedStyles) } catch ( e ) { throw new Error(e.message) }
        this._serverSocket.sendActionToClients('reload-use', [viewAssignemntsToSend])
        const viewRoutes = this._routes.viewRoutes()
        const viewRoute = viewRoutes.find(vr => vr.c === viewsc.component)
        if ( viewRoute ){
            const viewLoader = this.createViewLoader(viewsc.component, viewRoute.placement)
            this._clientBundler.writeModule(viewLoader.virtualLoader, viewLoader.virtualLoaderContent)
        }
    }

    async compile(){
        if ( !this._clientBundler ){
            return
        }
        
        const distPath = this.establishedDistPath()
        const stylePath = path.join(distPath, 'styles')
        if ( !fs.existsSync(stylePath) )
            fs.mkdirSync(stylePath)

        for ( let i = 0; i < this._styles.outputs.length; ++i ){
            let style = this._styles.outputs[i]
            const styleOutputPath = path.join(stylePath, `${style.output}`)
            fs.writeFileSync(styleOutputPath, style.content)
            log.i(`Asset written: ${path.relative(distPath, styleOutputPath)}`)
        }

        const assetPath = path.join(distPath, 'assets')
        if ( !fs.existsSync(assetPath) )
            fs.mkdirSync(assetPath, { recursive: true })

        for ( let i = 0; i < this._assets.length; ++i ){
            const assetOutputPath = path.join(assetPath, this._assets[i].output)
            const assetOutputDir = path.dirname(assetOutputPath)
            if ( !fs.existsSync(assetOutputDir) )
                fs.mkdirSync(assetOutputDir, { recursive: true })

            fs.writeFileSync(assetOutputPath, fs.readFileSync(this._assets[i].src))
            log.i(`Asset written: ${path.relative(distPath, assetOutputPath)}`)
        }

        try{
            const result = await this._clientBundler.build()
            const scriptsPath = path.join(distPath, 'scripts')
            fs.mkdirSync(scriptsPath, { recursive: true })
            const persistedImportMap = ImportMap.build(
                this._clientBundler.currentRun.packageList(),
                `${this.config.scriptsUrl}/`,
                this._clientBundler.config.outputPath
            )
            fs.writeFileSync(
                path.join(scriptsPath, ImportMap.OutputFile),
                `${JSON.stringify(persistedImportMap.toJSON(), null, 2)}\n`
            )
            log.i(`Bundle written at: ${scriptsPath} (${result.result.assets.length} assets)`)
        } catch (error) {
            log.e('Compilation failed:', error)
            throw error
        }
        
        let collectedBehaviors = []

        const viewRoutes = this._routes.viewRoutes()
        for ( let i = 0; i < viewRoutes.length; ++i ){
            const route = viewRoutes[i]
            const isSSR = route.render === ComponentRegistry.Components.ViewRoute.SSR || route.render === ComponentRegistry.Components.ViewRoute.SSC
            const isParameterless = !ComponentRegistry.Components.Route.hasParameters(route.url)
            const cacheable = isSSR && isParameterless && ((!route.data) || route.render === ComponentRegistry.Components.ViewRoute.SSC)
            if ( cacheable ){
                const performanceStart = performance.now()
                let data = null
                if ( route.data ){
                    if ( typeof route.data === 'function' ){
                        const functionResult = route.data(null)
                        data = functionResult instanceof Promise ? await functionResult : functionResult
                    } else {
                        data = route.data
                    }
                }
                
                const content = await this.renderRouteContent(route, data)
                const routeUrl = route.url.replaceAll('*', '-')
                const routePath = path.join(distPath, WebServer.urlToFileName(routeUrl))
                log.i(`Route written: ${path.relative(distPath, routePath)} in ${(performance.now() - performanceStart).toFixed(2)} ms`)
                fs.writeFileSync(routePath, content)
                
                if ( route.behaviors ){
                    route.behaviors.bundles.forEach(bundle => {
                        if ( !collectedBehaviors.find(cb => cb.outputName === bundle.outputName) ){
                            collectedBehaviors.push(bundle)
                        }
                    })
                }
            }
        }

        if ( collectedBehaviors.length ){
            const behaviorsPath = path.join(distPath, 'scripts', 'behavior')
            if ( !fs.existsSync(behaviorsPath) )
                fs.mkdirSync(behaviorsPath, { recursive: true })

            for ( let j = 0; j < collectedBehaviors.length; ++j ){
                const behavior = collectedBehaviors[j]
                const behaviorPath = `${behaviorsPath}/${behavior.outputName}`
                fs.writeFileSync(behaviorPath, behavior.content)
                log.i(`Behavior script written: scripts/behavior/${behavior.outputName}`)
            }
        }
        StyleChainProcessor.terminateWorkers()
        log.i(`Compilation succeeded at: ${distPath}`)
    }

    findPageByOutput(output){
        return this._pages.find( page => page.output === output )
    }

    async renderRouteCSR(route, req, res, next){
        let head = []
        const scriptType = route.bundleScriptType ? ` type="${route.bundleScriptType}"` : ''
        let body = [`<script${scriptType} src="${this.config.scriptsBaseUrl}${route.bundleScript}"></script>`]
        const importMapMarkup = (await this.routeImportMap(route, req)).headMarkup()
        if ( importMapMarkup ) 
            head.push(importMapMarkup)

        if ( route.data ){
            let data = null
            if ( typeof route.data === 'function' ){
                try{
                    const functionResult = route.data(req)
                    data = functionResult instanceof Promise ? await functionResult : functionResult
                } catch ( e ) {
                    if ( e instanceof PageNotFoundError ){
                        if ( e.recommendedAction.type === PageNotFoundError.Actions.Redirect ){
                            return e.recommendedAction.to ? res.redirect(e.recommendedAction.to) : res.redirect('/')
                        } else {
                            next()
                            return
                        }
                    } else if ( e instanceof PublicError && e.code ){
                        res.status(e.code)
                    } else {
                        log.e(e)
                    }
                }
            } else {
                data = route.data
            }
            const scriptContent = `<script data-purpose="page-load">window.__serverData__ = ${ImportMap.inlineJson(data)};</script>`
            head.push(scriptContent)
        }
        if ( route.styles.length ){
            head = head.concat(route.styles.map(s => `<link rel="stylesheet" data-purpose="scoped" type="text/css" href="${s}" />`))
        }
        const pageContent = route.pageInfo.preparedRender.render(head.join(''), '', body.join(''))

        res.send(pageContent)
        res.end()
    }

    async renderRouteContent(route, data, req, importMap = this.pageImportMap()){
        const page = route.page ? route.page : this.findPageByOutput('index.html').page

        const viewsc = this._scopedStyles.findScopedComponent(route.c)
        const viewStyles = this._scopedStyles.componentsForView(viewsc)
        ScopedAssignment.populateViewComponent(ScopedAssignmentControl.extractAssignmentMap(viewStyles), route.c)

        const scopedStyleLinks = this._scopedAssignmentControl.styleLinks(viewStyles, viewsc)

        const renderResult = await ServerViewRoute.createRender(
            route, 
            data,
            req, 
            page, 
            this._domEmulator, 
            this.config.baseUrl, 
            this.bundleLookupPath, 
            this._distPath,
            scopedStyleLinks, 
            viewStyles,
            this.config.runMode === WebServer.RunMode.Production
                ? ClientBundler.Config.Output.Files
                : ClientBundler.Config.Output.Memory,
            importMap
        )
        const render = renderResult.unwrapAnd((report) => report.forEach(WebServer.logError))
        return render
    }

    async renderRouteSSR(route, req, res, next, cacheDir, render){
        await this._clientBundler?.currentBuild
        if ( route.data ){
            if ( render && cacheDir && render === ComponentRegistry.Components.ViewRoute.SSC ){
                const cachePath = path.join(cacheDir, WebServer.urlToFileName(route.url))
                if ( fs.existsSync(cachePath ) ){
                    return res.sendFile(cachePath)
                }
            }
            const importMap = await this.routeImportMap(route, req)
            let data = null
            if ( typeof route.data === 'function' ){
                try{
                    const functionResult = route.data(req)
                    data = functionResult instanceof Promise ? await functionResult : functionResult
                } catch ( e ) {
                    if ( e instanceof PageNotFoundError ){
                        next()
                        return
                    } else {
                        log.e(e)
                    }
                }
            } else {
                data = route.data
            }
            this.renderRouteContent(route, data, req, importMap).then(content => {
                route.renderContent = content
                res.send(route.renderContent).end()
            }).catch(e => {
                log.e(e)
            })

        } else {
            if ( route.renderContent )
                return res.send(route.renderContent)

            if ( cacheDir ){
                const cachePath = path.join(cacheDir, WebServer.urlToFileName(route.url))
                if ( fs.existsSync(cachePath ) ){
                    return res.sendFile(cachePath)
                }
            }

            const importMap = await this.routeImportMap(route, req)
            this.renderRouteContent(route, null, req, importMap).then(content => {
                route.renderContent = content
                res.send(route.renderContent).end()
            }).catch(e => {
                log.e(e)
            })
        }
    }

    async getViewRoute(route, req, res, next){
        const render = this.config.runMode === WebServer.RunMode.Production 
            ? route.render 
            : this.config.renderMode === WebServer.RenderMode.Production ? route.render : ComponentRegistry.Components.ViewRoute.CSR

        // express 4 does not handle rejected handlers, an escaped error would crash the process
        try{
            if ( render === ComponentRegistry.Components.ViewRoute.CSR ){
                await this.renderRouteCSR(route, req, res, next)
            } else if ( render === ComponentRegistry.Components.ViewRoute.SSR || render === ComponentRegistry.Components.ViewRoute.SSC ){
                await this.renderRouteSSR(route, req, res, next)
            }
        } catch ( e ){
            next(e)
        }
    }

    async getViewRouteUseDist(route, cacheDir, req, res, next){
        const render = route.render
        try{
            if ( render === ComponentRegistry.Components.ViewRoute.CSR ){
                await this.renderRouteCSR(route, req, res, next)
            } else if ( render === ComponentRegistry.Components.ViewRoute.SSR || render === ComponentRegistry.Components.ViewRoute.SSC ){
                await this.renderRouteSSR(route, req, res, next, cacheDir, render)
            }
        } catch ( e ){
            next(e)
        }
    }

    static async refreshWatchedBundlerFiles(watcher, run){
        if (!watcher) {
            return
        }
        const clientBundlerGroup = watcher.findGroup('client-bundler')
        const clientBundlerManualGroup = watcher.findGroup('client-bundler-manual')
        const lvSources = []
        const plainInputs = []
        for (const input of run.result.inputPaths) {
            const sourcePath = await ClientBundler.lvSourceForBuildOutput(input)
            ;(sourcePath ? lvSources : plainInputs).push(sourcePath ?? input)
        }
        watcher.assignFiles(plainInputs, clientBundlerGroup)
        watcher.assignFiles(lvSources, clientBundlerManualGroup)
    }

    async serve(){
        let routes = this._routes
        this._clientBundler.on('compileReady', (run) => {
            WebServer.refreshWatchedBundlerFiles(this._watcher, run).catch((error) => log.e(error))
            if ( this._serverSocket ){
                this._serverSocket.sendActionToClients('reload', [])
            }
        })
        
        const initialRun = await this._clientBundler.rebuild()
        await WebServer.refreshWatchedBundlerFiles(this._watcher, initialRun)
        this._app.use(this._clientBundler.createMiddleware())

        if ( this._watcher ){
            const styleGroup = this._watcher.findGroup('style')
            styleGroup.onFileChange = (file) => {
                this._styles.reloadInputFile(file).catch(e => {
                    log.e(e.message)
                })
            }
            this._watcher.assignFiles(this._styles.inputFiles(), styleGroup)

            const clientBundlerGroup = this._watcher.findGroup('client-bundler')
            if ( clientBundlerGroup ){
                clientBundlerGroup.onFileChange = async () => {
                    try{
                        await this._clientBundler.rebuild()
                    } catch ( e ){
                        log.e(e)
                    }
                }
            }

            const clientBundlerManualGroup = this._watcher.findGroup('client-bundler-manual')
            if ( clientBundlerManualGroup ){
                clientBundlerManualGroup.onFileChange = async (file) => {
                    try{
                        await lvimport(file)
                    } catch ( e ){
                        log.e(e)
                    }
                    try{
                        await this._clientBundler.rebuild()
                    } catch ( e ){
                        log.e(e)
                    }
                }
            }
            
            if ( this._serverSocket ){
                this._styles.on('change', (outputs) => {
                    log.i(`Reloading styles: ${outputs.join(',')}`)
                    this._serverSocket.sendActionToClients('reload-style', [outputs])
                })
            }
        }

        /// Handle styles
    
        for ( let i = 0; i < this._styles.outputs.length; ++i ){
            let style = this._styles.outputs[i]
            this._app.get(`/styles/${style.output}`, (_req, res) => {
                res.setHeader('Content-Type', 'text/css');
                res.send(style.content);
            })
        }

        // Handle Assets
        
        for ( let i = 0; i < this._assets.length; ++i ){
            this._app.get('/' + this._assets[i].output, (_req, res) => {
                res.sendFile(this._assets[i].src)
            })
        }

        // Handle Behaviors

        const viewRoutes = routes.viewRoutes()
        this._app.get('/scripts/behavior/*', (req, res) => {
            for ( let i = 0; i < viewRoutes.length; ++i ){
                if ( ServerViewRoute.isType(viewRoutes[i]) ){ // VIEW Route
                    if ( viewRoutes[i].behaviors ){
                        for ( let j = 0; j < viewRoutes[i].behaviors.bundles.length; ++j ){
                            const bundle = viewRoutes[i].behaviors.bundles[j]
                            if ( `/scripts/behavior/${bundle.outputName}` === req.url){
                                res.setHeader('Content-Type', 'application/javascript')
                                res.send(bundle.content)
                                return
                            }
                        }
                    }
                }
            }
            res.status(404).send()
        })

        /// Handle routes

        routes.each((route) => {
            if ( ServerViewRoute.isType(route) ){
                this._app.get(route.url, route.userMiddleware, this.getViewRoute.bind(this, route))
            } else if ( ServerApiRoute.isType(route) && route.type === ServerApiRoute.GET ){
                this._app.get(route.url, route.userMiddleware, ErrorHandler.forward(route.f))
            } else if ( ServerApiRoute.isType(route) && route.type === ServerApiRoute.POST ){
                this._app.post(route.url, route.userMiddleware, ErrorHandler.forward(route.f))
            } else if ( ServerMiddlewareRoute.isType(route) ){
                this._app.use(route.url, route.f)
            } else if ( this._routePublisher ){
                this._routePublisher(route)
            }
        })

        if ( this._serverSocket )
            this._serverSocket.listen(this.config.port, () => log.i(`Listening on port ${this.config.port}!`));
        else
            this._app.listen(this.config.port, () => log.i(`Listening on port ${this.config.port}!`))
    }

    async run(){
        const distPath = this.establishedDistPath()

        this._app.use('/scripts', express.static(path.join(distPath, 'scripts'), {
            maxAge: this.config.staticFileHeaders.maxAge
        }))
        this._app.use('/styles', express.static(path.join(distPath, 'styles'),{
            maxAge: this.config.staticFileHeaders.maxAge
        }))
        this._app.use('/', express.static(path.join(distPath, 'assets'), { 
            maxAge: this.config.staticFileHeaders.maxAge,
            index: false 
        }))

        /// Handle routes

        let routes = this._routes
        routes.each(route => {
            if ( ServerViewRoute.isType(route) ){
                this._app.get(route.url, route.userMiddleware, this.getViewRouteUseDist.bind(this, route, distPath))
            } else if ( ServerApiRoute.isType(route) && route.type === ServerApiRoute.GET ){
                this._app.get(route.url, route.userMiddleware, ErrorHandler.forward(route.f))
            } else if ( ServerApiRoute.isType(route) && route.type === ServerApiRoute.POST ){
                this._app.post(route.url, route.userMiddleware, ErrorHandler.forward(route.f))
            } else if ( ServerMiddlewareRoute.isType(route) ){
                this._app.use(route.url, route.f)
            } else if ( this._routePublisher ){
                this._routePublisher(route)
            }
        })

        if ( this._serverSocket )
            this._serverSocket.listen(this.config.port, () => log.i(`Listening on port ${this.config.port}!`));
        else
            this._app.listen(this.config.port, () => log.i(`Listening on port ${this.config.port}!`))
    }
}

WebServer.RunMode = {
    Production: 0,
    Development: 1
}

WebServer.RenderMode = {
    Production: 0,
    Development: 1
}

WebServer.Configuration = WebServerConfiguration
WebServer.Init          = WebServerInit
