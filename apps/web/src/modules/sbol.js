import { set } from "lodash"
import { Graph, node, S2ComponentDefinition, S2ComponentInstance, SBOL2GraphView } from "sbolgraph"
import { TextBuffer } from "text-ranger"
import { mutateDocument, useAsyncLoader, useStore } from "./store"
import { HOMESPACE } from "./homespace"
import { isSourceObject, SourcePredicates } from "./sources"

const Prefix = `${HOMESPACE}/`

const Predicates = {
    RichDescription: `${Prefix}richDescription`,
    TargetOrganism: `${Prefix}targetOrganism`,
    Protein: `${Prefix}protein`,
    Reference: SourcePredicates.Reference,
    PubMedId: SourcePredicates.PubMedId,
    WasDerivedFrom: SourcePredicates.WasDerivedFrom,
}


/**
 * Add some additional utility members to the sboljs classes
 */
/**
 * The part SeqImprove curates: the document's top-level ComponentDefinition.
 *
 * sbolgraph's rootComponentDefinitions skips every ComponentDefinition that
 * anything references through sbol:definition, FunctionalComponents included.
 * Tools such as SBOLCanvas wrap the design in a ModuleDefinition whose
 * FunctionalComponent points at the top-level part, so that list comes back
 * empty. Fall back to the structural root, which only skips definitions used
 * as a sub-Component of another part.
 *
 * @param {SBOL2GraphView} view
 * @return {S2ComponentDefinition | undefined}
 */
export function getRootComponentDefinition(view) {
    return view.rootComponentDefinitions[0] ?? view.structurallyRootComponentDefinitions[0]
}

Object.defineProperty(SBOL2GraphView.prototype, "root", {
    get() {
        return getRootComponentDefinition(this)
    }
})

/**
 * Thrown when a document parses but holds no ComponentDefinition to curate,
 * e.g. an SBOLCanvas export with only a ModuleDefinition. Such a file is valid
 * SBOL2, so the generic "invalid SBOL" message would mislead.
 */
export class NoComponentDefinitionError extends Error {
    constructor() {
        super("The document contains no ComponentDefinition.")
        this.name = "NoComponentDefinitionError"
    }
}

Object.defineProperties(S2ComponentDefinition.prototype, {
    sequence: {
        get() { return this.sequences[0]?.elements; },
        set(value) {
            if (this.sequences) {
                if (this.sequences[0]) {
                    this.sequences[0].elements = value;                    
                } else {
                    this.sequences[0] = { elements: value };
                }
            } else {
                this.sequences = [ { elements: value } ];
            }

        },
    },

    richDescription: {
        get() { return this.getStringProperty(Predicates.RichDescription) },
        set(value) { this.setStringProperty(Predicates.RichDescription, value) },
    },

    title: {
        get() { return this.getStringProperty("http://purl.org/dc/terms/title") },
        set(value) { this.setStringProperty("http://purl.org/dc/terms/title", value) },
    },

    // role: {
    //     get() { return this.roles[0] },
    //     set(value) {
    //         this.addRole(value)
    //     }
    // },

    roles: {
        set(value) {
            const roles = this.roles.slice();
            roles.forEach(role => this.removeRole(role));
            value.forEach(role => this.addRole(role));
        }
    },

    targetOrganisms: {
        get() { return this.getUriProperties(Predicates.TargetOrganism) },
    },
    addTargetOrganism: {
        get() {
            return (function addTargetOrganism(uri) {
                this.insertUriProperty(Predicates.TargetOrganism, uri)
            }).bind(this)
        }
    },
    removeTargetOrganism: {
        get() {
            return (function removeTargetOrganism(uri) {
                this.graph.removeMatches(this.subject, Predicates.TargetOrganism, uri)
            }).bind(this)
        }
    },

    proteins: {
        get() { return this.getUriProperties(Predicates.Protein) },
    },
    addProtein: {
        get() {
            return (function addProtein(uri) {
                this.insertUriProperty(Predicates.Protein, uri)
            }).bind(this)
        }
    },
    removeProtein: {
        get() {
            return (function removeProtein(uri) {
                this.graph.removeMatches(this.subject, Predicates.Protein, uri)
            }).bind(this)
        }
    },

    // PubMed IDs are OBI_0001617 literals, DOIs and URLs are prov:wasDerivedFrom
    sources: {
        get() {
            return [Predicates.PubMedId, Predicates.WasDerivedFrom, Predicates.Reference].flatMap(predicate =>
                this.getProperties(predicate)
                    .filter(object => object.value.trim())
                    .map(object => ({
                        predicate,
                        value: object.value,
                        literal: object.termType == "Literal",
                    })))
        },
    },
    addSource: {
        get() {
            return (function addSource({ predicate, value }) {
                if (predicate == Predicates.PubMedId)
                    this.insertProperty(predicate, node.createStringNode(value))
                else
                    this.insertUriProperty(predicate, value)
            }).bind(this)
        }
    },
    removeSource: {
        get() {
            return (function removeSource(source) {
                this.getProperties(source.predicate)
                    .filter(object => isSourceObject(object, source))
                    .forEach(object => this.graph.removeMatches(this.subject, source.predicate, object))
            }).bind(this)
        }
    },
})


/**
 * Creates an SBOL document from the passed SBOL content.
 *
 * @export
 * @param {string} sbolContent
 * @return {SBOL2GraphView} 
 */
export async function createSBOLDocument(sbolContent) {
    let document = new SBOL2GraphView(new Graph());
    await document.loadString(sbolContent);

    if (!document.root) throw new NoComponentDefinitionError()

    // initialize rich description as regular description if one doesn't exist
    if (!document.root.richDescription) {
        document.root.richDescription = document.root.description
    }
    
    // The title is deliberately NOT defaulted to the display ID. A document
    // with no name should read as having no name, so the user enters a real one
    // instead of finding the field pre-filled with a value they never chose.

    return document
}

export function isfromSynBioHub(componentDefinition) {
    //expand to include every sbh instance
    if (componentDefinition.uriChain.includes('https://synbiohub.org')) return true

    return false
}

/**
 * Return the active status of any annotation in the sequenceAnnotations array
 *
 * @export
 * @param {array} sequenceAnnotations
 * @param {string} annotationId
 * @return {boolean} 
 */
export function hasSequenceAnnotation(sequenceAnnotations, annotationId) {
    const anno = sequenceAnnotations.find((sa) => sa.id == annotationId)

    return anno.enabled
}

/**
 * Returns the index of an annotation with the specified id
 * 
 * @export
 * @param {array} sequenceAnnotations
 * @param {string} annotationId
 * @return {boolean} 
 */
export function addSequenceAnnotation(sequenceAnnotations, annotationId) {
    if (hasSequenceAnnotation(sequenceAnnotations, annotationId)) return

    let annoIndex = sequenceAnnotations.findIndex((sa) => sa.id == annotationId)
    
    return annoIndex
}

/**
 * Returns the index of an annotation with the specified id
 * 
 * @export
 * @param {array} sequenceAnnotations
 * @param {string} annotationId
 * @return {boolean} 
 */
export function removeSequenceAnnotation(sequenceAnnotations, annotationId) {
    if (!hasSequenceAnnotation(sequenceAnnotations, annotationId)) return

    let annoIndex = sequenceAnnotations.findIndex((sa) => sa.id == annotationId)
    
    return annoIndex
}

/**
 * Return the active status of any annotation in the sequenceAnnotations array
 *
 * @export
 * @param {S2ComponentDefinition} componentDefinition
 * @param {string} annotationId
 * @return {boolean} 
 */
export function hasSequenceAnnotationSBOL(componentDefinition, annotationId) {
    return !!componentDefinition.sequenceAnnotations.find(sa => sa.persistentIdentity == annotationId)
}

/**
 * Removes any duplicate annotation and its associated component instance from SBOL document
 *
 * @export
  * @param {S2ComponentDefinition} componentDefinition
  * @param {array} sequenceAnnotations
 */
export function removeDuplicateComponentAnnotation(componentDefinition, id) {
    if (!hasSequenceAnnotationSBOL(componentDefinition, id))
        return

    const duplicateAnnotation = componentDefinition.sequenceAnnotations.find(sa => sa.persistentIdentity == id)
    if (!duplicateAnnotation) return;
    const associatedComponent = duplicateAnnotation.component

    const origIdNum = Number(id.slice(-1)) - 1 
    const originalAnnotation = componentDefinition.sequenceAnnotations.find(sa => sa.persistentIdentity == id.slice(0, -1) + origIdNum)

    if (originalAnnotation && originalAnnotation.rangeMax === duplicateAnnotation.rangeMax && originalAnnotation.rangeMin === duplicateAnnotation.rangeMin) {
        console.log("removing duplicate annotation: " + duplicateAnnotation.displayId)
        duplicateAnnotation.destroy()
        if (associatedComponent) {
            associatedComponent.destroy()
        }
    }
}

/**
 * Removes annotation, component instance, component definition, and associated sequence from SBOL document
 *
 * @export
  * @param {S2ComponentDefinition} componentDefinition
  * @param {array} sequenceAnnotations
 */
export function removeAnnotationWithDefinition(componentDefinition, id) {
    console.log(id)
    if (!hasSequenceAnnotationSBOL(componentDefinition, id))
        return

    const annotation = componentDefinition.sequenceAnnotations.find(sa => sa.persistentIdentity == id)
    if (!annotation) return;

    // A bare sequence feature (a GenBank import, for instance) has no Component,
    // and therefore no definition or sequence to clean up -- just the annotation
    // itself. This used to return early in that case, which meant an unchecked
    // GenBank feature was never actually removed on export.
    const associatedComponent = annotation.component
    const definition = associatedComponent?.definition
    const sequences = definition?.sequences

    if (sequences && sequences[0]) {
        sequences[0].destroy()
    }
    annotation.destroy()
    associatedComponent?.destroy()
    definition?.destroy()
}

export function incrementVersion(componentDefinition) {
    const version = Number(componentDefinition.version)

    componentDefinition.version = version + 1
}

/**
 * Finds existing SequenceAnnotations on a ComponentDefinition and returns
 * them in a form suitable for the store.
 *
 * @export
 * @param {S2ComponentDefinition} componentDefinition
 * @return {any[]} 
 */
export function getExistingSequenceAnnotations(componentDefinition) {
    // Only Range locations have coordinates to show. An annotation with none
    // (e.g. SBOLCanvas's GenericLocation for a part without a sequence) can't
    // be placed on the sequence, so it is left out of the list -- and so stays
    // in the document untouched, since exportDocument only deletes listed
    // annotations that are unchecked.
    return componentDefinition.sequenceAnnotations
        .filter(sa => sa.rangeLocations.length > 0)
        .map(sa => ({
            id: sa.persistentIdentity,
            name: sa.displayName,
            // Envelope from the first range — kept for backward compatibility.
            location: [sa.rangeLocations[0].start - 1, sa.rangeLocations[0].end],
            // All ranges as [start, end] pairs — wrap-around features on
            // circular plasmids have two ranges; the highlighter renders each.
            // Clamp start-1 to 0 so SYNBICT2's `start=0` wrap-around Range
            // doesn't produce a negative array index.
            locations: sa.rangeLocations.map(loc => [Math.max(0, loc.start - 1), loc.end]),
            // A SequenceAnnotation that points at a Component is a *part* annotation
            // (the region is a known component). One without is a bare sequence
            // feature -- what a GenBank import produces, since GenBank features
            // carry no component identity.
            isPart: !!sa.component,
            // Part annotations describe components that are genuinely in the
            // document, so they start checked. Bare features start unchecked, which
            // is what #196 asks for on a GenBank import. This matters beyond the
            // checkbox: exportDocument deletes everything left unchecked.
            enabled: !!sa.component,
        }))
}


export function parseTextAnnotations(description) {
    if (!description) {
        return { buffer: new TextBuffer(""), annotations: [] }
    }

    // Use a buffer to replace annotations with their regular text
    const reverseBuffer = new TextBuffer(description)

    const matches = [...description.matchAll(createAnnotationRegex(".+?"))]
    matches.forEach(match => {
        reverseBuffer.createAlias(match.index, match.index + match[0].length, match[1])
            .enable()
    })

    // project all the indeces to form regular text annotations
    const reverseResult = reverseBuffer.getText(true)
    const buffer = new TextBuffer(reverseResult.text)

    // map to annotations
    let annotations = reverseResult.patches.map((patch, i) => {
        const alias = buffer.createAlias(patch.projectedStart, patch.projectedEnd, matches[i][0])
        alias.enable()
        return {
            id: matches[i][2],
            displayId: matches[i][2].match(/[^\/]*$/)?.[0] ?? matches[i][2],
            label: patch.alias.text,
            mentions: [{ start: alias.start, end: alias.end, text: patch.alias.text, bufferPatch: alias }],
        }
    })

    // combine annotations with same ID
    annotations = Object.values(
        annotations.reduce((accum, anno) => {
            if (accum[anno.id])
                accum[anno.id].mentions.push(...anno.mentions)
            else
                accum[anno.id] = anno
            return accum
        }, {})
    )

    return { buffer, annotations }
}

/**
 * Creates a regular expression that searches for a text annotation with the
 * passed ID.
 *
 * @export
 * @param {string} id
 * @param {string} [flags="g"]
 * @return {RegExp} 
 */
export function createAnnotationRegex(id, flags = "g") {
    return new RegExp(`\\[([^\\]]*?)\\]\\((${id})\\)`, flags)
}

/**
 * Tests if a string is or contains a text annotation.
 *
 * @export
 * @param {string} text
 * @return {boolean} 
 */
export function isMention(text) {
    return createAnnotationRegex(".+?", "").test(text)
}

/**
 * Checks if the passed ComponentDefinition contains the text annotation specified
 * by the passed annotation ID.
 *
 * @export
 * @param {S2ComponentDefinition} componentDefinition
 * @param {string} annotationId
 * @return {boolean} 
 */
export function hasTextAnnotation(componentDefinition, annotationId) {
    return createAnnotationRegex(annotationId).test(componentDefinition.richDescription)
}

/**
 * Adds a text annotation with the information from the passed annotation object
 * to the passed ComponentDefinition.
 *
 * @export
 * @param {S2ComponentDefinition} componentDefinition
 * @param {{
 *      id: string,
 *      mentions: any[],
 * }} annoInfo
 * @param {TextBuffer} buffer
 */
export function addTextAnnotation(componentDefinition, annoInfo) {

    annoInfo.mentions.forEach(
        mention => mention.bufferPatch.enable()
    )

    const buffer = annoInfo.mentions[0]?.bufferPatch.buffer
    if (buffer) {
        componentDefinition.richDescription = buffer.getText()
        componentDefinition.description = buffer.originalText
    }
}

/**
 * Removes the text annotation matching the passed annotation ID from the passed
 * ComponentDefinition.
 *
 * @export
 * @param {S2ComponentDefinition} componentDefinition
 * @param {string} annotationId
 */
export function removeTextAnnotation(componentDefinition, annoInfo) {

    annoInfo.mentions.forEach(
        mention => mention.bufferPatch.disable()
    )

    const buffer = annoInfo.mentions[0]?.bufferPatch.buffer
    if (buffer) {
        componentDefinition.richDescription = buffer.getText()
        componentDefinition.description = buffer.originalText
    }
}