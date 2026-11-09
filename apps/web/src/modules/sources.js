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
 * Reads a typed source: digits are a PubMed ID; a DOI (bare, "doi:" or a doi.org link,
 * any registrant) becomes https://doi.org/<doi>; any other http(s) link without a login or an
 * IPv6 host is kept. Characters a URI can't hold (SICI DOIs have <, >, ;) are percent-encoded
 * so the export loads again.
 *
 * @param {string} text
 * @return {{ predicate: string, value: string } | null} null when it's none of those
 */
export function parseSource(text) {
    const input = text.trim()
    if (/^\d+$/.test(input))
        return { predicate: SourcePredicates.PubMedId, value: input }

    const doi = input.match(/^(?:doi:\s*|https?:\/\/(?:dx\.|www\.)?doi\.org\/)?(10\.\d{4,9}(?:\.\d+)*\/\S+)$/i)
    if (doi)
        return { predicate: SourcePredicates.WasDerivedFrom, value: `https://doi.org/${encodeUnsafe(doi[1], /[#?]/)}` }

    try {
        const url = new URL(input)
        // a login or an IPv6 host ([...], which the loader refuses in a URI) is turned down
        // rather than dropped or encoded, either of which would make it a different link
        if (/^https?:$/.test(url.protocol) && !/^(dx\.|www\.)?doi\.org$/i.test(url.hostname) && !/\s/.test(input)
            && !url.username && !url.password && !url.hostname.startsWith("["))
            return {
                predicate: SourcePredicates.WasDerivedFrom,
                value: `${url.protocol}//${url.host}${encodeUnsafe(url.pathname + url.search + url.hash)}`,
            }
    } catch { }
    return null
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
        return { error: "Not a PubMed ID (digits only), DOI (e.g., 10.1038/nature10212) or http(s) URL" }

    // a duplicate includes an older file's reference to the same link
    if (sources.some(s => s.value == source.value))
        return { error: "This source has already been added" }

    return { source }
}
