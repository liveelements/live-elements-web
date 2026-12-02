/**
 * Prefixes every top-level selector in a comma list with `prefix`, skipping commas inside
 * parentheses or quotes and selectors that already start with the prefix.
 */
export function prefixRuleSelector(selector, prefix){
    if ( selector.includes(',') ){
        let newSelector = ''
        let insideParentheses = 0
        let insideQuotes = false
        let currentSelector = ''

        for (let i = 0; i < selector.length; i++) {
            let char = selector[i]

            if (char === '(') insideParentheses++
            if (char === ')') insideParentheses--

            if (char === '"' || char === "'") {
                if (insideQuotes === char)
                    insideQuotes = false // Close quote
                else
                    if (!insideQuotes) insideQuotes = char // Open quote
            }

            // Handle comma separation (only at top level)
            if (char === ',' && insideParentheses === 0 && !insideQuotes) {
                currentSelector = currentSelector.trim()
                if (currentSelector && !currentSelector.startsWith(prefix)) {
                    newSelector += `${prefix} ${currentSelector}, `
                } else {
                    newSelector += `${currentSelector}, `
                }
                currentSelector = ''
            } else {
                currentSelector += char
            }
        }

        currentSelector = currentSelector.trim()
        if (currentSelector && !currentSelector.startsWith(prefix)) {
            newSelector += `${prefix} ${currentSelector}`
        } else {
            newSelector += currentSelector
        }

        return newSelector

    } else if ( !selector.startsWith(prefix)){
        return `${prefix} ${selector}`
    }
    return selector
}

/**
 * The postcss plugin that scopes a stylesheet: replaces `&Name` with the class looked up in
 * `lookups`, prefixes rules with `.defaultPrefix` when given, and unwraps `@initialize html|body`.
 * Doesn't import postcss; pass the result to your own `postcss([...])`.
 */
export function scopedCssPlugin({ lookups, defaultPrefix }){
    const plugin = () => {
        const df = defaultPrefix ? `.${defaultPrefix}` : ''
        return {
            postcssPlugin: 'rename-component-selectors',
            Once: (root) => {
                root.walkRules(rule => {
                    if (rule.parent.type === 'atrule' && rule.parent.name === 'keyframes'){
                        return
                    }

                    rule.selector = rule.selector.replace(/&([A-Za-z0-9_.-]+)\&?/g, (match, componentName) => {
                        return lookups[componentName] ? `.${lookups[componentName]}` : match
                    })
                    if (df)
                        rule.selector = prefixRuleSelector(rule.selector, df)
                })

                root.walkAtRules(rule => {
                    if ( rule.name === 'initialize' ){
                        const paramSegments = rule.params.split(' ')
                        const paramTags = paramSegments.map(p => p.indexOf('.') === -1 ? p : p.substring(0, p.indexOf('.')))
                        const paramNotAllowedNames = paramTags.filter(p => p !== 'body' && p !== 'html' )
                        if ( !paramNotAllowedNames.length ){
                            const ruleNodes = rule.nodes.map(node => node.toString()).join(';\n')
                            rule.replaceWith(`${rule.params}{\n${ruleNodes};\n}${rule.raws.after}`)
                        } else {
                            throw new Error(`Unknown initialize rule parameters: ${rule.params}`)
                        }
                    }
                })
            }
        }
    }
    plugin.postcss = true
    return plugin
}
