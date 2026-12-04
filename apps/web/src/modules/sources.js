// What a typed source is and where it goes in the SBOL. Kept in its own module (no
// imports besides the homespace) so the rules can be checked without loading a document.
import { HOMESPACE } from "./homespace"

export const SourcePredicates = {
    PubMedId: "http://purl.obolibrary.org/obo/OBI_0001617",
    WasDerivedFrom: "http://www.w3.org/ns/prov#wasDerivedFrom",
    // what older files used for every reference; still shown, never written
    Reference: `${HOMESPACE}/reference`,
}

/**
 * Reads a typed source: digits, "PMID: <n>" or a PubMed link is a PubMed ID (leading zeros
 * dropped; an all-zero ID, which PubMed can't open, is none); a DOI (bare, "doi:" or a
 * doi.org link with or without the scheme, any registrant) becomes https://doi.org/<doi>; any
 * other http(s) link without a login or an IPv6 host is kept, and one starting "www." without
 * a scheme gets https:// (as doi.org/... does).
 * Characters a URI can't hold (SICI DOIs have <, >, ;) are percent-encoded so the export
 * loads again.
 *
 * @param {string} text
 * @return {{ predicate: string, value: string } | null} null when it's none of those
 */
export function parseSource(text) {
    const input = text.trim()
    const pubMed = input.match(/^(?:pmid:?\s*)?(\d+)$/i)
        ?? input.match(/^(?:https?:\/\/)?(?:pubmed\.ncbi\.nlm\.nih\.gov|(?:www\.)?ncbi\.nlm\.nih\.gov\/pubmed)\/(\d+)\/?(?:[?#]\S*)?$/i)
    if (pubMed) {
        // refused here, so an all-zero PubMed link isn't kept as a plain link either
        const id = pubMedId(pubMed[1])
        return id ? { predicate: SourcePredicates.PubMedId, value: id } : null
    }

    const doi = parseDOI(input)
    if (doi)
        return { predicate: SourcePredicates.WasDerivedFrom, value: `https://doi.org/${encodeUnsafe(doi, /[#?]/)}` }

    const url = httpUrl(/^www\./i.test(input) ? `https://${input}` : input)
    // a login or an IPv6 host ([...], which the loader refuses in a URI) is turned down
    // rather than dropped or encoded, either of which would make it a different link
    if (url && !/^(dx\.|www\.)?doi\.org$/i.test(url.hostname) && !/\s/.test(input)
        && !url.username && !url.password && !url.hostname.startsWith("["))
        return {
            predicate: SourcePredicates.WasDerivedFrom,
            value: `${url.protocol}//${url.host}${encodeUnsafe(url.pathname + url.search + url.hash)}`,
        }
    return null
}

/**
 * The PubMed ID in a value, the way PubMed opens it: its digits with the leading zeros dropped.
 * Null when it isn't all digits or is all zeros (0, 000), which PubMed can't open. The one
 * check for both a typed ID and one loaded from a file.
 *
 * @param {string} text
 * @return {string | null}
 */
export function pubMedId(text) {
    return /^\d+$/.test(text) ? text.replace(/^0+/, "") || null : null
}

/**
 * The text as a URL when it's an http(s) link, otherwise null. The one check for whether a
 * source may be a link: a loaded file can hold any scheme there (javascript:, file:).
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

// the DOI in a bare DOI, "doi:" or doi.org link, without a sentence's trailing punctuation or
// (for a link) its ?query/#fragment, which are the link's and not the DOI's
function parseDOI(input) {
    const match = input.match(/^(doi:\s*|(?:https?:\/\/)?(?:dx\.|www\.)?doi\.org\/)?(10\.\d{4,9}(?:\.\d+)*\/\S+)$/i)
    if (!match) return null
    let doi = /doi\.org\/$/i.test(match[1] ?? "") ? match[2].replace(/[?#].*$/, "") : match[2]
    doi = doi.replace(/[.,;:!?'"]+$/, "")
    // a closing bracket is the sentence's unless the DOI opened one
    while (/[)\]]$/.test(doi) && count(doi, ")]") > count(doi, "(["))
        doi = doi.slice(0, -1).replace(/[.,;:!?'"]+$/, "")
    return /^10\.\d{4,9}(?:\.\d+)*\/./.test(doi) ? doi : null
}

function count(text, chars) {
    return [...text].filter(c => chars.includes(c)).length
}

// percent-encodes what the SBOL loader refuses in a URI ("Invalid URI"), plus any extra
// characters that would otherwise start a query or fragment
function encodeUnsafe(text, extra) {
    return [...text].map(c => /[<>"{}|\\^`\[\]\s]/.test(c) || extra?.test(c) ? encodeURIComponent(c) : c).join("")
}

/**
 * Whether an RDF object is the one a Sources row stands for. An older file can hold the same
 * link as both a URI and a literal, so the term kind has to match as well as the value.
 *
 * @param {{ termType: string, value: string }} object
 * @param {{ value: string, literal?: boolean }} source
 */
export function isSourceObject(object, source) {
    return object.value == source.value && (object.termType == "Literal") == !!source.literal
}

/**
 * Checks a typed source against the ones already listed.
 *
 * @param {string} text
 * @param {Array<{ value: string }>} sources already in the document, under any predicate
 * @return {{ source: { predicate: string, value: string } } | { error: string }}
 */
export function checkSource(text, sources) {
    const source = parseSource(text)
    if (!source)
        return { error: "Not a PubMed ID (e.g., 28966186), DOI (e.g., 10.1038/nature10212) or http(s) URL" }

    // a duplicate includes an older file's reference to the same link, and the same paper
    // written another way (a PubMed link for a listed ID, a DOI in other case or form)
    const key = sourceKey(source)
    if (sources.some(s => sourceKey(s) == key))
        return { error: "This source has already been added" }

    return { source }
}

// what a source points at: a listed value is read the way a typed one is, so
// http://dx.doi.org/10.1038/X, doi:10.1038/x and 10.1038/x are one DOI, and a PubMed
// link, "PMID: 0123" and 123 are one PubMed ID. Anything unreadable is its own value
function sourceKey({ value }) {
    const source = parseSource(value)
    if (!source) return value
    if (source.predicate == SourcePredicates.PubMedId) return `pmid:${source.value}`
    if (source.value.startsWith("https://doi.org/")) return `doi:${source.value.slice(16).toLowerCase()}`
    return source.value
}
