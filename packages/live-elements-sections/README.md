# live-elements-sections

Shared data shapes and rich text rendering for editable Live Elements sections,
usable on the server and in the browser.

```sh
npm install live-elements-sections
```

Import the LV interface for typed properties:

```lv
import live-elements-sections.data

component HeroData{
    string title: ''
    Image image: null
}
```

`Image` has two required string fields:

- `src`: a URL or a path relative to the site's base URL.
- `alt`: alternative text; an empty string is allowed.

Set the section's image field to `null` when no image is selected, and render a
placeholder in the section.

Tools read the type from the compiled declaration as
`live-elements-sections.data@Image`. Matching is by shape
(`{ src: string, alt: string }`); no hand-written runtime type or property metadata
is needed.
