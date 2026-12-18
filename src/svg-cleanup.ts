/**
 * Post-processes the SVG produced by the Skia SVG back-end so it is editable
 * in tools like Illustrator, Figma or Inkscape.
 *
 * Skia wraps every single drawn element in its own `<g clip-path="...">`, where
 * the clip is whatever clip Chromium had active at paint time (often the
 * bounding box of a whole map or chart). Design tools import each of those as
 * a separate clipping group the size of the clip, so clicking any shape
 * selects a huge invisible box instead of the shape.
 *
 * This pass:
 *   1. Inlines the root `<use href="#group_N">` so the drawing isn't hidden in `<defs>`.
 *   2. Drops clip wrappers that don't actually clip anything (the element's
 *      bounding box lies fully inside the clip rectangle).
 *   3. Merges runs of sibling wrappers that still share the same clip into one
 *      clipping group.
 *   4. Moves clip paths into the root `<defs>` and removes unused ones.
 *   5. Bakes simple color filters (used for e.g. CSS box-shadows) into fills.
 *   6. Restores `<pattern>` fills (see `preparePatterns`).
 *   7. Restores bold/italic text (see `prepareTextStyles`).
 *   8. Joins text runs on the same line so spacing survives font changes.
 *
 * IMPORTANT: this function is serialized with `.toString()` and evaluated
 * inside the rendered page, where it can use the browser's layout engine
 * (`getBBox`, `getCTM`). It must stay self-contained: no imports, no references
 * to anything outside its own body.
 */
export function cleanupSVG(
    source: string,
    patterns: PatternRecord[] = [],
    textStyles: TextStyleRecord[] = [],
): string {
    const SVG_NS = 'http://www.w3.org/2000/svg'
    const XLINK_NS = 'http://www.w3.org/1999/xlink'
    // Slack (in px) for floating-point noise when deciding whether a shape
    // fits inside its clip. Kept tiny so removing a clip never changes pixels.
    const TOLERANCE = 0.01

    const parsed = new DOMParser().parseFromString(source, 'image/svg+xml')

    if (parsed.querySelector('parsererror')) {
        return source
    }

    // Render the SVG off-screen so geometry APIs work. Not `display: none`,
    // which makes getBBox() return zeros.
    const host = document.createElement('div')

    host.setAttribute(
        'style',
        'position:absolute;left:-100000px;top:0;visibility:hidden;pointer-events:none;',
    )

    const svg = document.importNode(parsed.documentElement, true) as unknown as SVGSVGElement

    host.appendChild(svg)
    document.documentElement.appendChild(host)

    try {
        const hrefOf = (el: Element) =>
            el.getAttribute('href') ?? el.getAttributeNS(XLINK_NS, 'href')

        const countReferences = () => {
            const counts = new Map<string, number>()
            const bump = (id: string) =>
                counts.set(id, (counts.get(id) ?? 0) + 1)

            for (const el of Array.from(svg.querySelectorAll('*'))) {
                const href = hrefOf(el)

                if (href?.startsWith('#')) {
                    bump(href.slice(1))
                }

                for (const attr of Array.from(el.attributes)) {
                    for (const match of attr.value.matchAll(/url\(#([^)]+)\)/g)) {
                        bump(match[1])
                    }
                }
            }

            return counts
        }

        // A root <defs>, kept as the first child, to collect hoisted resources.
        let rootDefs = Array.from(svg.children).find(
            (el) => el.localName === 'defs',
        )

        if (!rootDefs) {
            rootDefs = document.createElementNS(SVG_NS, 'defs')
            svg.insertBefore(rootDefs, svg.firstChild)
        }

        // 1. Inline `<use href="#group_N">` elements that are the only
        //    reference to a group living in <defs>.
        {
            const refs = countReferences()

            for (const use of Array.from(svg.querySelectorAll('use'))) {
                const href = hrefOf(use)

                if (!href?.startsWith('#') || use.closest('defs')) {
                    continue
                }

                const id = href.slice(1)
                const target = svg.querySelector(`[id="${CSS.escape(id)}"]`)

                if (
                    !target ||
                    target.localName !== 'g' ||
                    refs.get(id) !== 1 ||
                    target.parentElement?.localName !== 'defs' ||
                    // Only a bare <use> can be swapped without changing placement.
                    Array.from(use.attributes).some(
                        (a) => a.localName !== 'href',
                    )
                ) {
                    continue
                }

                use.replaceWith(target)
            }
        }

        // Bake simple color filters into the shape's own fill/stroke.
        //
        // Skia's SVG back-end expresses a "tint with color X" (SrcIn color
        // filter) as <filter><feFlood/><feComposite in="flood"/></filter>.
        // With no `in2`, browsers composite the flood onto itself, so the
        // filter paints its whole bounding box solid (e.g. CSS link underlines
        // become filled boxes). Design tools handle SVG filters badly anyway,
        // so recolor the shape directly and drop the filter.
        {
            const SHAPES = new Set([
                'path', 'rect', 'ellipse', 'circle', 'polygon', 'polyline', 'line', 'text',
            ])

            for (const el of Array.from(svg.querySelectorAll('[filter]'))) {
                const ref = el
                    .getAttribute('filter')!
                    .trim()
                    .match(/^url\(#([^)]+)\)$/)
                const filter = ref
                    ? svg.querySelector(`filter[id="${CSS.escape(ref[1])}"]`)
                    : null
                const [flood, composite] = filter
                    ? Array.from(filter.children)
                    : []

                if (
                    !filter ||
                    filter.children.length !== 2 ||
                    flood.localName !== 'feFlood' ||
                    composite.localName !== 'feComposite' ||
                    composite.hasAttribute('in2')
                ) {
                    continue
                }

                // Skia emits "atop" for SrcIn (pure recolor); anything else
                // just needs the missing input fixed.
                if (
                    composite.getAttribute('operator') !== 'atop' ||
                    !SHAPES.has(el.localName)
                ) {
                    composite.setAttribute('in2', 'SourceGraphic')
                    continue
                }

                const color = flood.getAttribute('flood-color') ?? 'black'
                const opacity = Number(flood.getAttribute('flood-opacity') ?? 1)
                const recolor = (paint: 'fill' | 'stroke') => {
                    const current = el.getAttribute(paint)

                    if (paint === 'fill' ? current === 'none' : !current || current === 'none') {
                        return
                    }

                    el.setAttribute(paint, color)

                    if (opacity !== 1) {
                        const key = `${paint}-opacity`
                        const prev = Number(el.getAttribute(key) ?? 1)

                        el.setAttribute(key, String(prev * opacity))
                    }
                }

                const fill = el.getAttribute('fill')
                const stroke = el.getAttribute('stroke')

                // A gradient/pattern paint has per-pixel alpha we can't fold
                // into a flat color; leave those alone (with the input fixed).
                if (fill?.startsWith('url(') || stroke?.startsWith('url(')) {
                    composite.setAttribute('in2', 'SourceGraphic')
                    continue
                }

                recolor('fill')
                recolor('stroke')
                el.removeAttribute('filter')
            }

            const refs = countReferences()

            for (const filter of Array.from(svg.querySelectorAll('filter'))) {
                if (!refs.get(filter.id)) {
                    filter.remove()
                }
            }
        }

        // Restore pattern fills: shapes painted with a placeholder color by
        // preparePatterns() get a copy of the original <pattern>, transformed
        // so its tiles land where they were on the page.
        if (patterns.length) {
            const byColor = new Map(
                patterns.map((p) => [p.color.toLowerCase(), p]),
            )
            const clones = new Map<string, string>()
            let count = 0

            for (const el of Array.from(
                svg.querySelectorAll('[fill], [stroke]'),
            ) as SVGGraphicsElement[]) {
                for (const paint of ['fill', 'stroke'] as const) {
                    const record = byColor.get(
                        (el.getAttribute(paint) ?? '').toLowerCase(),
                    )

                    if (!record) {
                        continue
                    }

                    const outCTM = el.getCTM()

                    if (!outCTM) {
                        continue
                    }

                    // pattern space -> output root = page matrix; express it
                    // in the output element's own user space.
                    const m = DOMMatrix.fromMatrix(outCTM)
                        .inverse()
                        .multiply(DOMMatrix.fromFloat64Array(
                            Float64Array.from(record.matrix),
                        ))
                    const transform = `matrix(${[m.a, m.b, m.c, m.d, m.e, m.f]
                        .map((n) => +n.toFixed(6))
                        .join(' ')})`
                    const key = `${record.color}|${transform}`
                    let id = clones.get(key)

                    if (!id) {
                        const doc = new DOMParser().parseFromString(
                            `<svg xmlns="${SVG_NS}">${record.markup}</svg>`,
                            'image/svg+xml',
                        )
                        const pattern = document.importNode(
                            doc.documentElement.firstElementChild!,
                            true,
                        )

                        id = `pattern_${count++}`
                        pattern.setAttribute('id', id)
                        pattern.setAttribute('patternTransform', transform)
                        rootDefs.appendChild(pattern)
                        clones.set(key, id)
                    }

                    el.setAttribute(paint, `url(#${id})`)
                }
            }
        }

        // Restore font weight/style. Skia only writes font-weight when the
        // font file itself is bold, so synthetic bold (common when web fonts
        // aren't loaded) is lost. Match each <text> back to the page text it
        // came from by content and position, and copy the computed style.
        // The matches are reused below to join runs that share a line.
        const normalize = (t: string) =>
            t.replace(/\s+/g, ' ').trim().toLowerCase()
        const textRecords = textStyles.map((r) => ({
            ...r,
            text: normalize(r.text),
        }))
        const textMatches = new Map<Element, typeof textRecords[number]>()

        for (const el of Array.from(
            svg.querySelectorAll('text'),
        ) as SVGTextElement[]) {
            const text = normalize(el.textContent ?? '')
            const ctm = el.getCTM()

            if (!text || !ctm || !textRecords.length) {
                continue
            }

            const size = parseFloat(el.getAttribute('font-size') ?? '16')
            // A point just above the baseline, inside the glyph box.
            const origin = new DOMPoint(
                parseFloat(el.getAttribute('x') ?? '0') + 1,
                parseFloat(el.getAttribute('y') ?? '0') - size * 0.3,
            ).matrixTransform(ctm)

            const match = textRecords.find(
                (r) =>
                    r.text.includes(text) &&
                    r.rects.some(
                        ([x, y, w, h]) =>
                            origin.x >= x - 2 &&
                            origin.x <= x + w + 2 &&
                            origin.y >= y - 2 &&
                            origin.y <= y + h + 2,
                    ),
            )

            if (!match) {
                continue
            }

            textMatches.set(el, match)

            if (match.weight !== '400') {
                el.setAttribute(
                    'font-weight',
                    match.weight === '700' ? 'bold' : match.weight,
                )
            }

            if (match.style !== 'normal') {
                el.setAttribute('font-style', match.style)
            }
        }

        // 2. Hoist clip paths into the root <defs>. They're reusable resources
        //    and some tools mis-handle clipPath elements interleaved with art.
        for (const clip of Array.from(svg.querySelectorAll('clipPath'))) {
            if (clip.parentElement !== rootDefs && !clip.closest('defs g')) {
                rootDefs.appendChild(clip)
            }
        }

        // Resolve a clip-path reference to the list of rectangles it
        // represents (a clipPath can itself be clipped). Returns null if any
        // link in the chain isn't a plain axis-aligned rectangle.
        const rectCache = new Map<string, DOMRect[] | null>()
        const clipRects = (id: string): DOMRect[] | null => {
            if (rectCache.has(id)) {
                return rectCache.get(id)!
            }

            rectCache.set(id, null) // guard against cycles

            const clip = svg.querySelector(`clipPath[id="${CSS.escape(id)}"]`)
            let result: DOMRect[] | null = null

            if (clip && clip.children.length === 1) {
                const shape = clip.children[0] as SVGGraphicsElement
                const units = clip.getAttribute('clipPathUnits')
                const isPlainRect =
                    shape.localName === 'rect' &&
                    !shape.hasAttribute('transform') &&
                    !shape.hasAttribute('clip-path') &&
                    !Number(shape.getAttribute('rx') ?? 0) &&
                    !Number(shape.getAttribute('ry') ?? 0) &&
                    (!units || units === 'userSpaceOnUse')

                if (isPlainRect) {
                    result = [shape.getBBox()]

                    const parentRef = clip
                        .getAttribute('clip-path')
                        ?.match(/^url\(#([^)]+)\)$/)

                    if (parentRef) {
                        const parent = clipRects(parentRef[1])

                        result = parent ? [...result, ...parent] : null
                    }
                }
            }

            rectCache.set(id, result)

            return result
        }

        // Bounding box of `el` (stroke included) in `space`'s user coordinates.
        const boundsIn = (el: SVGGraphicsElement, space: SVGGraphicsElement) => {
            const box = el.getBBox()
            const elCTM = el.getCTM()
            const spaceCTM = space.getCTM()

            if (!elCTM || !spaceCTM) {
                return null
            }

            const m = spaceCTM.inverse().multiply(elCTM)
            const stroke = (() => {
                const style = getComputedStyle(el)

                return style.stroke && style.stroke !== 'none'
                    ? parseFloat(style.strokeWidth) / 2 || 0
                    : 0
            })()

            const corners = [
                [box.x - stroke, box.y - stroke],
                [box.x + box.width + stroke, box.y - stroke],
                [box.x - stroke, box.y + box.height + stroke],
                [box.x + box.width + stroke, box.y + box.height + stroke],
            ].map(([x, y]) => new DOMPoint(x, y).matrixTransform(m))

            const xs = corners.map((p) => p.x)
            const ys = corners.map((p) => p.y)

            return {
                left: Math.min(...xs),
                top: Math.min(...ys),
                right: Math.max(...xs),
                bottom: Math.max(...ys),
            }
        }

        const isClipWrapper = (el: Element): el is SVGGElement =>
            el.localName === 'g' &&
            el.attributes.length === 1 &&
            el.hasAttribute('clip-path') &&
            !el.closest('defs')

        // 3. Remove clip wrappers whose contents are entirely inside the clip.
        for (const wrapper of Array.from(svg.querySelectorAll('g[clip-path]'))) {
            if (!isClipWrapper(wrapper)) {
                continue
            }

            const ref = wrapper
                .getAttribute('clip-path')!
                .match(/^url\(#([^)]+)\)$/)
            const rects = ref ? clipRects(ref[1]) : null

            if (!rects) {
                continue
            }

            const fits = Array.from(wrapper.children).every((child) => {
                const bounds = boundsIn(child as SVGGraphicsElement, wrapper)

                return (
                    bounds &&
                    rects.every(
                        (r) =>
                            bounds.left >= r.x - TOLERANCE &&
                            bounds.top >= r.y - TOLERANCE &&
                            bounds.right <= r.x + r.width + TOLERANCE &&
                            bounds.bottom <= r.y + r.height + TOLERANCE,
                    )
                )
            })

            if (fits) {
                wrapper.replaceWith(...Array.from(wrapper.childNodes))
            }
        }

        // 4. Merge consecutive sibling wrappers that use the same clip into a
        //    single clipping group.
        for (const parent of Array.from(svg.querySelectorAll('svg, g'))) {
            let current: Element | null = null

            for (const child of Array.from(parent.children)) {
                if (
                    current &&
                    isClipWrapper(child) &&
                    child.getAttribute('clip-path') ===
                        current.getAttribute('clip-path')
                ) {
                    // Keep whitespace between merged elements tidy.
                    while (current.nextSibling && current.nextSibling !== child) {
                        current.nextSibling.remove()
                    }

                    current.append(...Array.from(child.childNodes))
                    child.remove()
                } else {
                    current = isClipWrapper(child) ? child : null
                }
            }
        }

        // 6. Join text runs that continue each other on the same line into a
        //    single <text> with <tspan>s. Skia emits one <text> per style
        //    change (e.g. a bold phrase, a link), each pinned to an x position
        //    measured with the fonts available at capture time, and drops the
        //    spaces between them. In any other font (e.g. real Open Sans Bold
        //    on a designer's machine) runs overlap or gaps vanish. Joined
        //    runs flow naturally in whatever font is used, and edit as one
        //    line in design tools.
        {
            const num = (el: Element, name: string) =>
                parseFloat(el.getAttribute(name) ?? '0')
            const runText = (el: Element) =>
                (el.textContent ?? '').replace(/\s+/g, ' ').trim()

            const continues = (a: SVGTextElement, b: SVGTextElement) => {
                if (
                    a.getAttribute('transform') !== b.getAttribute('transform') ||
                    Math.abs(num(a, 'y') - num(b, 'y')) > 0.5 ||
                    num(b, 'x') <= num(a, 'x')
                ) {
                    return false
                }

                const size = num(a, 'font-size') || 16
                const gap = num(b, 'x') - (num(a, 'x') + a.getComputedTextLength())

                return gap > -0.5 * size && gap < size
            }

            // Was there whitespace between the two runs in the page's text?
            const spaceBetween = (a: SVGTextElement, b: SVGTextElement) => {
                const ra = textMatches.get(a)
                const rb = textMatches.get(b)
                const ta = runText(a).toLowerCase()
                const tb = runText(b).toLowerCase()

                if (ra && rb && ra !== rb) {
                    const aEnds = ra.text.endsWith(ta)
                    const bStarts = rb.text.startsWith(tb)

                    if (!bStarts) {
                        return rb.text[rb.text.indexOf(tb) - 1] === ' '
                    }

                    if (!aEnds) {
                        return ra.text[ra.text.indexOf(ta) + ta.length] === ' '
                    }

                    return ra.spaceAfter || rb.spaceBefore
                }

                if (ra && ra === rb) {
                    const ia = ra.text.indexOf(ta)
                    const ib = ra.text.indexOf(tb, ia + ta.length)

                    if (ia >= 0 && ib >= 0) {
                        return ra.text.slice(ia + ta.length, ib).includes(' ')
                    }
                }

                // No page text to go on: judge by the gap.
                const size = num(a, 'font-size') || 16

                return num(b, 'x') - (num(a, 'x') + a.getComputedTextLength()) > 0.15 * size
            }

            const join = (line: SVGTextElement[]) => {
                const names = new Set(
                    line.flatMap((el) => el.getAttributeNames()),
                )

                names.delete('x')
                names.delete('y')

                const common = Array.from(names).filter((name) =>
                    line.every(
                        (el) =>
                            el.getAttribute(name) ===
                            line[0].getAttribute(name),
                    ),
                )
                const merged = document.createElementNS(SVG_NS, 'text')

                for (const name of common) {
                    merged.setAttribute(name, line[0].getAttribute(name)!)
                }

                merged.setAttribute('x', line[0].getAttribute('x')!)
                merged.setAttribute('y', line[0].getAttribute('y')!)

                line.forEach((el, i) => {
                    if (i > 0 && spaceBetween(line[i - 1], el)) {
                        merged.append(' ')
                    }

                    const own = el
                        .getAttributeNames()
                        .filter((n) => n !== 'x' && n !== 'y' && !common.includes(n))

                    if (!own.length) {
                        merged.append(runText(el))
                        return
                    }

                    const tspan = document.createElementNS(SVG_NS, 'tspan')

                    for (const name of own) {
                        tspan.setAttribute(name, el.getAttribute(name)!)
                    }

                    tspan.textContent = runText(el)
                    merged.append(tspan)
                })

                // Take the last run's place, so the text still paints above
                // anything drawn between the runs (link underlines etc.).
                line[line.length - 1].replaceWith(merged)
                line.slice(0, -1).forEach((el) => el.remove())
            }

            for (const parent of Array.from(svg.querySelectorAll('svg, g'))) {
                if (parent.closest('defs')) {
                    continue
                }

                const texts = Array.from(parent.children).filter(
                    (el) => el.localName === 'text' && !el.firstElementChild,
                ) as SVGTextElement[]
                const lines: SVGTextElement[][] = []

                for (const text of texts) {
                    const line = lines[lines.length - 1]

                    if (line && continues(line[line.length - 1], text)) {
                        line.push(text)
                    } else {
                        lines.push([text])
                    }
                }

                // Measure everything before changing anything.
                lines.filter((line) => line.length > 1).forEach(join)
            }
        }

        // 5. Drop clip paths nothing references anymore.
        {
            const refs = countReferences()

            for (const clip of Array.from(svg.querySelectorAll('clipPath'))) {
                if (!refs.get(clip.id)) {
                    clip.remove()
                }
            }
        }

        // Remove empty <defs> left behind by inlining.
        for (const defs of Array.from(svg.querySelectorAll('defs'))) {
            if (defs.children.length === 0 && defs !== rootDefs) {
                defs.remove()
            }
        }

        return (
            '<?xml version="1.0" encoding="utf-8" ?>\n' +
            new XMLSerializer().serializeToString(svg)
        )
    } finally {
        host.remove()
    }
}

export interface PatternRecord {
    /** Placeholder color the shapes were painted with during capture. */
    color: string
    /** Standalone `<pattern>` markup, in userSpaceOnUse units. */
    markup: string
    /** Pattern space -> output SVG root coordinates (a, b, c, d, e, f). */
    matrix: number[]
}

/**
 * Runs in the page *before* capture. Skia's SVG back-end can't express SVG
 * `<pattern>` fills (Chromium hands it a picture shader) and paints them
 * black. This swaps every pattern fill/stroke for a unique placeholder color
 * and records what to put back; `cleanupSVG` then restores the patterns.
 *
 * Like `cleanupSVG`, it is serialized with `.toString()`: keep it
 * self-contained.
 */
export function preparePatterns(): PatternRecord[] {
    const records = new Map<string, PatternRecord>()
    const STYLE_PROPS = [
        'fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity',
        'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity',
    ]
    const page = new DOMMatrix()
        .scale(devicePixelRatio)
        .translate(scrollX, scrollY)

    const parseLength = (value: string | null, fallback: number) => {
        if (value == null || value === '') {
            return fallback
        }

        return value.trim().endsWith('%')
            ? parseFloat(value) / 100
            : parseFloat(value)
    }

    const resolvePattern = (url: string) => {
        const id = url.match(/url\(["']?[^#]*#([^"')]+)["']?\)/)?.[1]
        const el = id ? document.getElementById(id) : null

        return el instanceof SVGPatternElement ? el : null
    }

    for (const el of Array.from(
        document.querySelectorAll('svg *'),
    ) as SVGGraphicsElement[]) {
        if (!(el instanceof SVGGeometryElement) || el.closest('pattern, defs, clipPath, mask')) {
            continue
        }

        const style = getComputedStyle(el)

        for (const paint of ['fill', 'stroke'] as const) {
            const pattern = resolvePattern(style.getPropertyValue(paint))
            const screenCTM = el.getScreenCTM()

            if (!pattern || !screenCTM) {
                continue
            }

            const objectUnits =
                pattern.getAttribute('patternUnits') !== 'userSpaceOnUse'
            const contentObjectUnits =
                pattern.getAttribute('patternContentUnits') === 'objectBoundingBox'
            const box = objectUnits || contentObjectUnits ? el.getBBox() : null

            let x = parseLength(pattern.getAttribute('x'), 0)
            let y = parseLength(pattern.getAttribute('y'), 0)
            let width = parseLength(pattern.getAttribute('width'), 0)
            let height = parseLength(pattern.getAttribute('height'), 0)

            if (objectUnits && box) {
                x = box.x + x * box.width
                y = box.y + y * box.height
                width *= box.width
                height *= box.height
            }

            const patternTransform =
                pattern.patternTransform.baseVal.consolidate()?.matrix
            const matrix = page
                .multiply(DOMMatrix.fromMatrix(screenCTM))
                .multiply(
                    patternTransform
                        ? DOMMatrix.fromMatrix(patternTransform)
                        : new DOMMatrix(),
                )

            const key = [
                pattern.id,
                matrix.toString(),
                x, y, width, height,
                contentObjectUnits && box ? [box.x, box.y, box.width, box.height] : '',
            ].join('|')

            let record = records.get(key)

            if (!record) {
                const clone = pattern.cloneNode(false) as SVGPatternElement

                for (const attr of ['id', 'href', 'xlink:href', 'patternTransform', 'class', 'style']) {
                    clone.removeAttribute(attr)
                }

                clone.setAttribute('patternUnits', 'userSpaceOnUse')
                clone.setAttribute('x', String(x))
                clone.setAttribute('y', String(y))
                clone.setAttribute('width', String(width))
                clone.setAttribute('height', String(height))

                let target: Element = clone

                if (contentObjectUnits && box && !pattern.hasAttribute('viewBox')) {
                    clone.removeAttribute('patternContentUnits')
                    target = clone.appendChild(
                        document.createElementNS('http://www.w3.org/2000/svg', 'g'),
                    )
                    target.setAttribute(
                        'transform',
                        `translate(${box.x} ${box.y}) scale(${box.width} ${box.height})`,
                    )
                }

                // Copy the tile contents with their computed paint inlined,
                // since page stylesheets won't come along.
                for (const child of Array.from(pattern.children)) {
                    const copy = child.cloneNode(true) as Element
                    const sources = [child, ...Array.from(child.querySelectorAll('*'))]
                    const copies = [copy, ...Array.from(copy.querySelectorAll('*'))]

                    sources.forEach((source, i) => {
                        const computed = getComputedStyle(source)

                        for (const prop of STYLE_PROPS) {
                            copies[i].setAttribute(prop, computed.getPropertyValue(prop))
                        }

                        copies[i].removeAttribute('class')
                        copies[i].removeAttribute('style')
                    })

                    target.appendChild(copy)
                }

                const n = records.size + 1

                record = {
                    // Unlikely-to-collide placeholder: #01xxxx
                    color: `#01${((n >> 8) & 0xff).toString(16).padStart(2, '0')}${(n & 0xff).toString(16).padStart(2, '0')}`,
                    markup: new XMLSerializer().serializeToString(clone),
                    matrix: [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f],
                }

                records.set(key, record)
            }

            el.style.setProperty(paint, record.color, 'important')
        }
    }

    return Array.from(records.values())
}

export interface TextStyleRecord {
    text: string
    weight: string
    style: string
    /** Whitespace right before / after this text in the page's text flow. */
    spaceBefore: boolean
    spaceAfter: boolean
    /** Boxes in output SVG coordinates: [x, y, width, height]. */
    rects: number[][]
}

/**
 * Runs in the page before capture: records every piece of text on the page
 * with its computed font weight/style, where it sits, and whether whitespace
 * surrounds it, so `cleanupSVG` can re-apply bold/italic and rejoin runs.
 * Serialized with `.toString()`: keep it self-contained.
 */
export function prepareTextStyles(): TextStyleRecord[] {
    const records: TextStyleRecord[] = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    const scale = devicePixelRatio
    const nodes: Text[] = []

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.parentElement?.closest('script, style, noscript')) {
            nodes.push(node as Text)
        }
    }

    nodes.forEach((node, i) => {
        const parent = node.parentElement
        const text = node.data

        if (!parent || !text.trim()) {
            return
        }

        const style = getComputedStyle(parent)

        range.selectNodeContents(node)

        let rects = Array.from(range.getClientRects())

        if (!rects.length) {
            rects = [parent.getBoundingClientRect()]
        }

        records.push({
            text,
            weight: style.fontWeight,
            style: style.fontStyle,
            spaceBefore: /^\s/.test(text) || (i > 0 && /\s$/.test(nodes[i - 1].data)),
            spaceAfter: /\s$/.test(text) || (i + 1 < nodes.length && /^\s/.test(nodes[i + 1].data)),
            rects: rects
                .filter((r) => r.width > 0 && r.height > 0)
                .map((r) => [
                    (r.left + scrollX) * scale,
                    (r.top + scrollY) * scale,
                    r.width * scale,
                    r.height * scale,
                ]),
        })
    })

    return records
}
