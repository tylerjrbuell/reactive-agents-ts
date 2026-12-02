/**
 * Reasoning that leaks into answer content when thinking is switched off.
 *
 * A model with a thinking-only template (for example a thinking-only build
 * served by Ollama) may keep reasoning after the request sends the off switch
 * (`think: false`). The server then stops splitting the reasoning into its own
 * channel, so the reasoning arrives at the START of the answer content, closed
 * by a `</think>` tag, often with no opening `<think>` (the template opened it
 * in the prompt). Measured shape (qwen3:4b, think:false, 2026-12-02 A/B):
 * thinking channel empty, same output tokens as the thinking-on arm, content
 * `"Okay, let's see. ...\n</think>\n\nThe analysis has been completed..."`.
 *
 * The split is decided from the response text only, never from a model id or
 * family name. Only a LEADING reasoning block counts:
 *   - opened form: the content (after whitespace) starts with `<think>`; the
 *     block ends at the first `</think>`. Unclosed at the end of the response:
 *     the whole content is reasoning.
 *   - bare-close form: no opening tag; the first `</think>` stands on a line
 *     of its own (only spaces or tabs beside it). A literal `</think>` inside
 *     a sentence never counts, so normal answers that mention the tag are
 *     returned unchanged.
 *
 * One splitter serves both paths: `complete()` feeds the whole text once,
 * `stream()` feeds chunks and gets the answer text released as soon as the
 * block is decided (bytes held only while the answer is still undecided).
 */

const OPEN = '<think>'
const CLOSE = '</think>'

/** What a split released: reasoning for the thinking channel, text for the answer. */
export type ReasoningSplit = {
    /** Reasoning recovered from the content (trimmed). Absent = none found. */
    readonly thinking?: string
    /** Answer text released to the caller. Absent = nothing to release yet. */
    readonly text?: string
}

/** Streaming splitter: feed chunks with `push`, then call `finish` once at stream end. */
export type LeadingReasoningSplitter = {
    /** Feed one content chunk; returns what can be released now. */
    readonly push: (chunk: string) => ReasoningSplit
    /** End of response: releases everything still held. */
    readonly finish: () => ReasoningSplit
    /** Whether any reasoning was recovered from the content so far. */
    readonly recovered: () => boolean
}

/** Answer text after a closing tag: the line break(s) that separated it are dropped. */
const answerAfter = (text: string, closeEnd: number): string => text.slice(closeEnd).replace(/^\s+/, '')

/**
 * Index of a bare `</think>` standing on a line of its own, or -1. While the
 * stream is open (`atEnd` false) the line must already be terminated by a
 * line break, since the next chunk could still add text on the same line.
 */
function bareCloseIndex(text: string, atEnd: boolean): number {
    const re = atEnd ? /(^|\n)[ \t]*<\/think>[ \t]*(\r?\n|$)/ : /(^|\n)[ \t]*<\/think>[ \t]*\r?\n/
    const m = re.exec(text)
    return m ? text.indexOf(CLOSE, m.index) : -1
}

/** Build a splitter for one response. Stateless across responses: make one per call. */
export function makeLeadingReasoningSplitter(): LeadingReasoningSplitter {
    let held = ''
    let decided = false
    let recovered = false
    // After a closing tag the answer's leading line breaks may arrive in later chunks: drop them too.
    let trimLead = false

    const release = (thinking: string, text: string, afterTag: boolean): ReasoningSplit => {
        decided = true
        held = ''
        trimLead = afterTag && text.length === 0
        const reasoning = thinking.trim()
        if (reasoning.length > 0) recovered = true
        return {
            ...(reasoning.length > 0 ? { thinking: reasoning } : {}),
            ...(text.length > 0 ? { text } : {}),
        }
    }

    const passThrough = (chunk: string): ReasoningSplit => {
        const text = trimLead ? chunk.replace(/^\s+/, '') : chunk
        if (text.length > 0) trimLead = false
        return text.length > 0 ? { text } : {}
    }

    const decide = (atEnd: boolean): ReasoningSplit | undefined => {
        const lead = held.replace(/^\s+/, '')
        if (lead.startsWith(OPEN)) {
            const body = lead.slice(OPEN.length)
            const close = body.indexOf(CLOSE)
            if (close >= 0) return release(body.slice(0, close), answerAfter(body, close + CLOSE.length), true)
            return atEnd ? release(body, '', false) : undefined
        }
        // The opening tag may still be arriving in pieces ("<thi").
        if (!atEnd && lead.length < OPEN.length && OPEN.startsWith(lead)) return undefined
        const close = bareCloseIndex(held, atEnd)
        if (close >= 0) return release(held.slice(0, close), answerAfter(held, close + CLOSE.length), true)
        return atEnd ? release('', held, false) : undefined
    }

    return {
        push: (chunk) => {
            if (decided) return passThrough(chunk)
            held += chunk
            return decide(false) ?? {}
        },
        finish: () => (decided ? {} : decide(true) ?? {}),
        recovered: () => recovered,
    }
}

/** Whole-response form of {@link makeLeadingReasoningSplitter}: `answer` is the content with the leading block removed. */
export function splitLeadingReasoning(content: string): { readonly answer: string; readonly thinking?: string } {
    const splitter = makeLeadingReasoningSplitter()
    const first = splitter.push(content)
    const last = splitter.finish()
    const thinking = first.thinking ?? last.thinking
    return { answer: (first.text ?? '') + (last.text ?? ''), ...(thinking !== undefined ? { thinking } : {}) }
}

/**
 * The observed outcome of a thinking-off request, for
 * `ResolvedParams.thinkingSuppressed`:
 *   - `undefined` when thinking was not requested off (`think !== false`), or
 *     when the response was cut at the token cap with no reasoning found (a
 *     reasoning block may have been cut before its closing tag: unknown);
 *   - `false` when the model still reasoned (separate thinking channel, or a
 *     leading block recovered from the content);
 *   - `true` when the response finished and carried no reasoning.
 */
export function thinkingOffOutcome(
    think: boolean | undefined,
    sawReasoning: boolean,
    truncated: boolean,
): boolean | undefined {
    if (think !== false) return undefined
    if (sawReasoning) return false
    return truncated ? undefined : true
}
