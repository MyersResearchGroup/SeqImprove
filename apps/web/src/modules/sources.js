import { HOMESPACE } from "./homespace"

export const SourcePredicates = {
    PubMedId: "http://purl.obolibrary.org/obo/OBI_0001617",
    WasDerivedFrom: "http://www.w3.org/ns/prov#wasDerivedFrom",
    // legacy, read but never written
    Reference: `${HOMESPACE}/reference`,
}

/**
 * Parses a typed PubMed ID, DOI or http(s) URL into a source.
 *
 * @param {string} text
 * @return {{ predicate: string, value: string } | null} null if unrecognized
 */
export function parseSource(text) {
    const input = text.trim()
    const pubMed = input.match(/^(?:pmid:?\s*)?(\d+)$/i)
        ?? input.match(/^(?:https?:\/\/)?(?:pubmed\.ncbi\.nlm\.nih\.gov|(?:www\.)?ncbi\.nlm\.nih\.gov\/pubmed)\/(\d+)\/?(?:[?#]\S*)?$/i)
    if (pubMed) {
        // refuse an all-zero id here so it doesn't fall through as a plain link
        const id = pubMedId(pubMed[1])
        return id ? { predicate: SourcePredicates.PubMedId, value: id } : null
    }

    const doi = parseDOI(input)
    if (doi)
        return { predicate: SourcePredicates.WasDerivedFrom, value: `https://doi.org/${encodeUnsafe(doi, /[#?]/)}` }

    const url = httpUrl(/^www\./i.test(input) ? `https://${input}` : input)
    // refuse logins and IPv6 hosts, since stripping or encoding them changes the link
    if (url && !/^(dx\.|www\.)?doi\.org$/i.test(url.hostname) && !/\s/.test(input)
        && !url.username && !url.password && !url.hostname.startsWith("["))
        return {
            predicate: SourcePredicates.WasDerivedFrom,
            value: `${url.protocol}//${url.host}${encodeUnsafe(url.pathname + url.search + url.hash)}`,
        }
    return null
}

/**
 * The PubMed ID as PubMed opens it, without leading zeros, or null if it can't be opened.
 *
 * @param {string} text
 * @return {string | null}
 */
export function pubMedId(text) {
    return /^\d+$/.test(text) ? text.replace(/^0+/, "") || null : null
}

/**
 * The text as a URL if it's http(s), the only schemes safe to link, otherwise null.
 *
 * @param {string} text
 * @return {URL | null}
 */
export function httpUrl(text) {
    try {
        const url = new URL(text)
        return /^https?:$/.test(url.protocol) ? url : null
    } catch {
        return null
    }
}

// the DOI without trailing punctuation or a link's query and fragment
function parseDOI(input) {
    const match = input.match(/^(doi:\s*|(?:https?:\/\/)?(?:dx\.|www\.)?doi\.org\/)?(10\.\d{4,9}(?:\.\d+)*\/\S+)$/i)
    if (!match) return null
    let doi = /doi\.org\/$/i.test(match[1] ?? "") ? match[2].replace(/[?#].*$/, "") : match[2]
    doi = doi.replace(/[.,;:!?'"]+$/, "")
    // drop a closing bracket the DOI didn't open
    while (/[)\]]$/.test(doi) && count(doi, ")]") > count(doi, "(["))
        doi = doi.slice(0, -1).replace(/[.,;:!?'"]+$/, "")
    return /^10\.\d{4,9}(?:\.\d+)*\/./.test(doi) ? doi : null
}

function count(text, chars) {
    return [...text].filter(c => chars.includes(c)).length
}

// percent-encode what the SBOL loader rejects in a URI, so the export loads again
function encodeUnsafe(text, extra) {
    return [...text].map(c => /[<>"{}|\\^`\[\]\s]/.test(c) || extra?.test(c) ? encodeURIComponent(c) : c).join("")
}

/**
 * Whether an RDF object is this source, term kind included since a link can be a URI or a literal.
 *
 * @param {{ termType: string, value: string }} object
 * @param {{ value: string, literal?: boolean }} source
 * @return {boolean}
 */
export function isSourceObject(object, source) {
    return object.value == source.value && (object.termType == "Literal") == !!source.literal
}

/**
 * Checks a typed source against the ones already listed.
 *
 * @param {string} text
 * @param {Array<{ value: string }>} sources already listed
 * @return {{ source: { predicate: string, value: string } } | { error: string }}
 */
export function checkSource(text, sources) {
    const source = parseSource(text)
    if (!source)
        return { error: "Not a PubMed ID (e.g., 28966186), DOI (e.g., 10.1038/nature10212) or http(s) URL" }

    // also catches the same paper written another way
    const key = sourceKey(source)
    if (sources.some(s => sourceKey(s) == key))
        return { error: "This source has already been added" }

    return { source }
}

// normalized form of a source for duplicate checks
function sourceKey({ value }) {
    const source = parseSource(value)
    if (!source) return value
    if (source.predicate == SourcePredicates.PubMedId) return `pmid:${source.value}`
    if (source.value.startsWith("https://doi.org/")) return `doi:${source.value.slice(16).toLowerCase()}`
    return source.value
}
