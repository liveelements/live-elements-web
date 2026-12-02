import { markdown } from '@codemirror/lang-markdown'

/**
 * CodeMirror languages for `CodeEditorView`'s `config.language` beyond the ones it names (`css`,
 * `javascript`). They live here, not in `CodeEditorView`, so a page that only edits code doesn't
 * bundle them: `config: { language: CodeEditorLanguages.markdown }`.
 */
export class CodeEditorLanguages {
    static markdown = markdown
}
