import { app, BrowserWindow } from 'electron'

import {
    cleanupSVG,
    preparePatterns,
    prepareTextStyles,
    PatternRecord,
    TextStyleRecord,
} from './svg-cleanup'

export interface Options {
    full?: boolean
    wait?: number
    width?: number
    height?: number
    format?: 'svg' | 'pdf' | 'png' | 'jpg' | 'webp'
    /** Simplify SVG output for editing in design tools (default: true) */
    cleanup?: boolean
}

app.dock?.hide()
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('no-sandbox')
app.on('window-all-closed', () => {})

export async function html2svg(
    url: string,
    {
        full,
        wait,
        format,
        width = 1920,
        height = 1080,
        cleanup = true,
    }: Options = {},
) {
    const mode = getMode(format ?? 'svg')

    await app.whenReady()

    const args = [
        '--mute-audio',
        '--disable-audio-output',
        '--disable-dev-shm-usage',
        '--force-color-profile=srgb',
    ]

    if (mode === 0) {
        args.push('--html2svg-svg-mode', '--disable-remote-fonts')
    }

    const page = new BrowserWindow({
        width,
        height,
        show: false,
        webPreferences: {
            sandbox: false,
            offscreen: true,
            additionalArguments: args,
        },
    })

    try {
        await new Promise<void>((resolve, reject) =>
            Promise.resolve()
                .then(async () => {
                    const timeout = setTimeout(() => {
                        page.webContents.off('did-finish-load', listener)

                        reject(new Error('timeout'))
                    }, 10_000)
                    const listener = () => {
                        clearTimeout(timeout)

                        resolve()
                    }

                    page.webContents.once('did-finish-load', listener)

                    await page.loadURL(url)
                })
                .catch(reject),
        )

        await page.webContents.executeJavaScriptInIsolatedWorld(1, [
            {
                code: `
                    new Promise(resolve => {
                        const style = document.createElement('style')

                        style.innerHTML = trustedTypes
                            .createPolicy('html2svg/scrollbar-css', { createHTML: x => x })
                            .createHTML(\`
                                *::-webkit-scrollbar,
                                *::-webkit-scrollbar-track,
                                *::-webkit-scrollbar-thumb {
                                    display: none;
                                }
                            \`)

                        document.head.appendChild(style)
                        scrollTo({ top: document.body.scrollHeight })

                        requestAnimationFrame(() => {
                            scrollTo({ top: 0 })

                            requestAnimationFrame(() =>
                                setTimeout(resolve, ${(wait ?? 0) * 1000})
                            )
                        })
                    })
                `,
            },
        ])

        // Pattern fills can't survive Skia's SVG back-end; swap them for
        // placeholder colors now and restore them during cleanup.
        const patterns: PatternRecord[] =
            mode === 0 && cleanup
                ? await page.webContents.executeJavaScriptInIsolatedWorld(1, [
                      { code: `(${preparePatterns.toString()})()` },
                  ])
                : []
        const textStyles: TextStyleRecord[] =
            mode === 0 && cleanup
                ? await page.webContents.executeJavaScriptInIsolatedWorld(1, [
                      { code: `(${prepareTextStyles.toString()})()` },
                  ])
                : []

        const buffer: ArrayBuffer = await page.webContents.executeJavaScript(`
            getPageContentsAsSVG(
                ${full ? 0 : height} * devicePixelRatio,
                ${mode},
                document.title,
            )
        `)

        if (mode !== 0 || !cleanup) {
            return Buffer.from(buffer)
        }

        const svg: string = await page.webContents.executeJavaScriptInIsolatedWorld(1, [
            {
                code: `(${cleanupSVG.toString()})(${JSON.stringify(
                    Buffer.from(buffer).toString('utf-8'),
                )}, ${JSON.stringify(patterns)}, ${JSON.stringify(textStyles)})`,
            },
        ])

        return Buffer.from(svg, 'utf-8')
    } finally {
        page.destroy()
    }
}

function getMode(format: string) {
    switch (format) {
        case 'svg':
            return 0
        case 'pdf':
            return 1
        case 'png':
            return 2
        case 'jpg':
        case 'jpeg':
            return 3
        case 'webp':
            return 4
        default:
            throw new Error(`Unsupported output format: ${format}`)
    }
}
