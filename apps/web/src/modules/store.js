import _, { remove } from "lodash"
import create from "zustand"
import produce from "immer"
import { getSearchParams, showErrorNotification } from "./util"
import { addSequenceAnnotation, addTextAnnotation, createSBOLDocument, getExistingSequenceAnnotations, hasSequenceAnnotation, hasTextAnnotation, parseTextAnnotations, removeAnnotationWithDefinition, removeDuplicateComponentAnnotation, removeSequenceAnnotation, removeTextAnnotation, isfromSynBioHub, NoComponentDefinitionError } from "./sbol"
import { fetchAnnotateSequence, fetchAnnotateText, fetchSBOL, cleanSBOL, deleteLibrary } from "./api"
import { forgetLibrary } from "./savedLibraries"
import { Graph, SBOL2GraphView } from "sbolgraph"
import fileDownload from "js-file-download"
import { FILE_TYPES } from "./fileTypes"
import { CLEANED_URI_PREFIXES } from "./homespace"
import { requestFromParent, sharesSynBioHubLogin } from "./embedded"

// SeqImprove's Log in waiting on SynBioSuite's login form. a session SynBioSuite applies in the meantime
// drops that request; its answer, if it comes later, is handled like any push
let synBioSuiteLogin = null

// a session from SynBioSuite needs a token and an http(s) SynBioHub address, https only in a production
// build; anything else counts as logged out. a registryURL that isn't one is left out
function validSharedSession(session) {
    const isUrl = (value, protocols) => {
        if (typeof value !== "string") return false;
        try { return protocols.includes(new URL(value).protocol); } catch { return false; }
    };
    const protocols = import.meta.env.DEV ? ["https:", "http:"] : ["https:"];
    if (typeof session?.token !== "string" || !session.token || !isUrl(session.urlPrefix, protocols)) return null;
    return { ...session, registryURL: isUrl(session.registryURL, protocols) ? session.registryURL : null };
}

// SynBioSuite object type id for its Plasmids panel (sent as panelType in the embed handshake)
export const PLASMID_PANEL_TYPE = "synbio.object-type.plasmid"


// create store
export const useStore = create((set, get) => ({

    /** 
     * SBOL URI
     * @type {string | undefined} */
    uri: undefined,


    /** 
     * Raw SBOL content
     * @Type {string} */
    sbolContent: null,

    /**
     * roles used in SBOL document for curation form
     * @type {string[]} */
    roles: [],
    types: [],
    // object type SynBioSuite opened us for (e.g. synbio.object-type.plasmid), null when standalone
    hostPanelType: null,

    /** 
     * Parsed SBOL document
     * @type {SBOL2GraphView} */
    document: null,
    loadingSBOL: false,
    libraryImported: false,
    loadSBOL: async(sbol, fileType = FILE_TYPES.SBOL2) => {
        set({ loadingSBOL: true });

        try {
            // const result = await loader?.(...args);
            try {
                var sbolUrl = new URL(sbol);
            }
            catch (err) {}

            // if it's a URL, fetch it; otherwise, just use it as the content
            var sbolContent = sbolUrl ? await fetchSBOL(sbolUrl.href) : sbol;
            // Replace https://identifiers.org with https://ontobee.org
            // sbolContent = sbolContent.replace('https://identifiers.org', 'https://ontobee.org');
            
            var document = await createSBOLDocument(sbolContent);
            
            // parse out existing text annotations
            const { buffer: richDescriptionBuffer, annotations: textAnnotations } = parseTextAnnotations(document.root.richDescription);

            // get existing sequence annotations
            const sequenceAnnotations = getExistingSequenceAnnotations(document.root);            
            // if (!document.root.sequence) {                
            //     throw("Failed to process sbol content");
            // }            
                
            // set description as rich description text
            document.root.description = richDescriptionBuffer.originalText;

            // set roles to be the same as from document
            // opened from SynBioSuite's plasmid panel: default to engineered plasmid + circular
            const isPlasmid = get().hostPanelType === PLASMID_PANEL_TYPE
            // the GenBank converter tags the root with "sequence source" (SO:0002206) from the source feature, which isn't a real role
            const hasOnlySourceRole = document.root.roles.length > 0 && document.root.roles.every(r => r === "http://identifiers.org/so/SO:0002206")
            if (document.root.roles.length < 1 || (isPlasmid && hasOnlySourceRole)) document.root.roles = [isPlasmid ? "http://identifiers.org/so/SO:0000637" : "http://identifiers.org/so/SO:0000804"] //default to engineered plasmid / engineered region
            if (isPlasmid && !document.root.types.some(t => t.startsWith('http://identifiers.org/so/SO:')))
                document.root.addType("http://identifiers.org/so/SO:0000988") // circular
            const roles = document.root.roles;
            const types = document.root.types;   
            
            
            const fromSynBioHub = isfromSynBioHub(document.root); 
            let isFileEdited = false
            let isUriCleaned = false
            let nameChanged = false

            // uriChain is a ';'-joined string, so this is a substring test.
            // Legacy homespaces count as cleaned -- see CLEANED_URI_PREFIXES.
            if (CLEANED_URI_PREFIXES.some(prefix => document.root.uriChain.includes(prefix))) isUriCleaned = true

            set({
                // ...result,
                isFileEdited,
                isUriCleaned,
                nameChanged,
                sbolContent,
                document,
                roles,
                types,
                uri: sbolUrl?.href,
                richDescriptionBuffer,
                textAnnotations,
                sequenceAnnotations,
                isfromSynBioHub,
                loadingSBOL: false
            });
        } catch (err) {
            console.log(`${fileType} loading error:`, err)

            // A valid SBOL file with nothing to curate: say so instead of
            // claiming the file is malformed.
            if (err instanceof NoComponentDefinitionError) {
                showErrorNotification("No Part Found", [
                    "The file is valid SBOL, but it contains no ComponentDefinition (part) to curate.",
                    "• SeqImprove needs at least one ComponentDefinition, ideally with a sequence",
                    "• If exported from SBOLCanvas, add a part to the design before exporting"
                ]);
                return;
            }

            // print detailed error messages with instructions & things to verify - specified for each file type.
            switch(fileType){
                case FILE_TYPES.GENBANK:
                    showErrorNotification("GenBank Processing Error", [
                        "The converted SBOL document is invalid. This may be due to:",
                        "• Complex GenBank features that don't convert properly",
                        "• Missing required sequence information", 
                        "• Unsupported annotation types"
                    ]);
                    break;

                case FILE_TYPES.FASTA:
                    showErrorNotification("FASTA Processing Error", [
                        "Could not create a valid SBOL document from the FASTA file. Please check:",
                        "• Sequence contains only valid DNA characters (A, T, G, C)",
                        "• FASTA header format is correct",
                        "• File is not corrupted"
                    ]);
                    break;

                case FILE_TYPES.FROM_SCRATCH:
                    showErrorNotification("Template Loading Error", 
                        "Could not load the blank template. This is likely a server issue. Please try refreshing the page.");
                    break;

                case FILE_TYPES.TEST_FILE:
                    showErrorNotification("Test File Error", 
                        "Could not load the test file. This is likely a server issue. Please try uploading your own file instead.");
                    break; 

                case FILE_TYPES.SBOL2:
                default:
                    showErrorNotification("SBOL Format Error", [
                        "Could not interpret the file as a valid SBOL document. Please ensure:",
                        "• File is properly formatted SBOL2 XML",
                        "• File is not corrupted or truncated",
                        "• XML structure is valid"
                    ]);
                    break;
            }
        } finally {
            set({ loadingSBOL: false });
        }
    },

    replaceDocumentForIDChange: async (newSBOLcontent) => {
      const newDoc = await createSBOLDocument(newSBOLcontent);

      set ({ document: newDoc,  sbolContent: newSBOLcontent, nameChanged: true });
    },
    
    exportDocument: (download = true) => {
        const annotations = get().sequenceAnnotations

        //remove duplicate annotation and component instance
        for (const rootAnno of get().document.root.sequenceAnnotations) {
            for (const anno of annotations) {
                if (rootAnno.persistentIdentity && (anno.id.slice(0, -2) === rootAnno.persistentIdentity.slice(0, -2) && rootAnno.persistentIdentity.slice(-1) >= 2)) { //potential bug: persistentIdentities may match but locations are different. The second instance will be removed if the part appears multiple times in the sequence
                    removeDuplicateComponentAnnotation(get().document.root, rootAnno.persistentIdentity)
                }
            }
        }


        //if disabled(in annos array but enabled=false), REMOVE: component & sequence annotation (children of root component definition), component definition, associated sequence
        for (const anno of annotations) {
            if (!anno.enabled) removeAnnotationWithDefinition(get().document.root, anno.id)
        }


        const xml = get().document.serializeXML();
        
        if (download) {
            fileDownload(xml, `${get().document.root.displayId}.xml`);
        }
        
        return xml;
    },

    serializeXML: () => {
        // get().document.changeURIPrefix('https://seqimprove.org/');
        // console.log(get().document.uriPrefixes);
        return get().document.serializeXML();
    },

    // SynbioHubLogin, SessionToken
    // components and synBioHubCredentials() in api.js read the session from here. sessionStorage
    // only keeps SeqImprove's own login across a reload; a session SynBioSuite shares stays in memory
    isLoggedInToSomeSynBioHub: !!sessionStorage.getItem("SynBioHubSessionToken"),
    synBioHubSessionToken: sessionStorage.getItem("SynBioHubSessionToken"),
    synBioHubUrlPrefix: sessionStorage.getItem("synBioHubUrlPrefix"),
    // whose login is in use. 'own' is SeqImprove's own form: standalone, embedded by a page that
    // isn't SynBioSuite, or a SynBioSuite too old to answer. embedded in SynBioSuite it's 'pending'
    // until SynBioSuite answers (neither login shows), then 'shared': SynBioSuite's login, or its
    // logout, is the one in use
    synBioHubLoginSource: 'own',
    // the user logged in with SeqImprove's own form in this page (not a token an earlier page left
    // in sessionStorage); a late answer from SynBioSuite doesn't replace that login
    synBioHubLoginMadeHere: false,
    synBioHubUsername: null,
    // where the shared login's collection URIs live, when SynBioSuite says; null otherwise
    synBioHubRegistryURL: null,
    loggingInWithSynBioSuite: false,
    logout: () => {
        sessionStorage.removeItem("SynBioHubSessionToken");
        sessionStorage.removeItem("synBioHubUrlPrefix");
        set({ isLoggedInToSomeSynBioHub: false, synBioHubSessionToken: null });
        set({ synBioHubUrlPrefix: '' });        
    },
    login: (token, urlPrefix) => {
        sessionStorage.setItem("SynBioHubSessionToken", token);
        sessionStorage.setItem("synBioHubUrlPrefix", urlPrefix);
        set({
            isLoggedInToSomeSynBioHub: true,
            synBioHubSessionToken: token,
            synBioHubUrlPrefix: urlPrefix,
            synBioHubLoginSource: 'own',
            synBioHubLoginMadeHere: true,
            synBioHubUsername: null,
            synBioHubRegistryURL: null,
        });        
    },       
    // embedded in SynBioSuite: ask it for its session. if it doesn't answer in time, SeqImprove's
    // own login (and any token it left in sessionStorage) comes back
    startSharedSynBioHubLogin: async () => {
        if (!sharesSynBioHubLogin()) return;
        set({ synBioHubLoginSource: 'pending', isLoggedInToSomeSynBioHub: false, synBioHubSessionToken: null, synBioHubUrlPrefix: '', synBioHubRegistryURL: null });
        try {
            const reply = await requestFromParent({ type: "getSynBioHubSession" }, "synBioHubSession");
            get().applySharedSynBioHubSession(reply.session);
        } catch {
            if (get().synBioHubLoginSource !== 'pending') return;
            const token = sessionStorage.getItem("SynBioHubSessionToken");
            set({
                synBioHubLoginSource: 'own',
                isLoggedInToSomeSynBioHub: !!token,
                synBioHubSessionToken: token,
                synBioHubUrlPrefix: sessionStorage.getItem("synBioHubUrlPrefix"),
            });
        }
    },
    // SynBioSuite's answer, or a session it pushed (null once it logged out). after SynBioSuite
    // took too long to answer, a late one still applies, unless the user has logged in with
    // SeqImprove's own form in this page since
    applySharedSynBioHubSession: session => {
        if (!sharesSynBioHubLogin()) return;
        if (get().synBioHubLoginSource === 'own' && get().synBioHubLoginMadeHere) return;
        session = validSharedSession(session);
        // ends a Log in still waiting on SynBioSuite: its finally stops the spinner
        synBioSuiteLogin?.abort();
        synBioSuiteLogin = null;
        set({
            synBioHubLoginSource: 'shared',
            isLoggedInToSomeSynBioHub: !!session,
            synBioHubSessionToken: session ? session.token : null,
            synBioHubUrlPrefix: session ? session.urlPrefix : '',
            synBioHubUsername: session ? session.username || null : null,
            synBioHubRegistryURL: session ? session.registryURL : null,
        });
    },
    // SynBioHub turned down (401) the token a request used. a shared one: ask SynBioSuite again, and if
    // it has nothing better (no login, or the same token), it's logged out here and its Log in shows.
    // SeqImprove's own login stays as it was
    synBioHubTokenRejected: async token => {
        if (get().synBioHubLoginSource !== 'shared') return;
        let session = null;
        try {
            session = (await requestFromParent({ type: "getSynBioHubSession" }, "synBioHubSession")).session;
        } catch {}
        // a login SynBioSuite pushed meanwhile (or before: a late 401 for an older token) is the newer word
        if (get().synBioHubSessionToken !== token) return;
        get().applySharedSynBioHubSession(session?.token === token ? null : session);
    },
    // SeqImprove's Log in while SynBioSuite's login is the one in use: opens SynBioSuite's login
    // form, and SynBioSuite answers with the session once that form closes
    loginWithSynBioSuite: async () => {
        const login = new AbortController();
        synBioSuiteLogin = login;
        set({ loggingInWithSynBioSuite: true });
        try {
            const reply = await requestFromParent({ type: "openSynBioHubLogin" }, "synBioHubSession", 10 * 60 * 1000, login.signal);
            get().applySharedSynBioHubSession(reply.session);
        } catch (err) {
            if (err.name !== "AbortError") console.error("SynBioSuite login failed:", err);
        } finally {
            set({ loggingInWithSynBioSuite: false });
        }
    },


    // Sequence Annotations
    sequenceAnnotations: [],
    importedLibraries: [],

    loadingSequenceAnnotations: false,

    loadSequenceAnnotations: async (...args) => {
        set({ loadingSequenceAnnotations: true });
        let allLibraries = []
        if (get().sequencePartLibrariesSelected) allLibraries = get().sequencePartLibrariesSelected.concat(args[0])
            else allLibraries = allLibraries.concat(args[0])

        try {
            const result = await fetchAnnotateSequence({
                sbolContent: get().document.serializeXML(),
                selectedLibraryFileNames: allLibraries.map(lib => lib.value),
                isUriCleaned: get().isUriCleaned,
                algorithm: args[1],
                allowSimilarDNAMatches: args[2],
                allowSimilarMatches: args[3],
                codonMatches: args[4],
                includeHypothetical: args[5],
                isCircular: args[6],
                dnaIdentityThreshold: args[7],
                applyNms: args[8],
                minFeatureLength: args[9],
            }) ?? [];

            let { fetchedAnnotations = [], synbictDoc } = result;

            // The server ran clean_target_document, which drops every annotation
            // that references a Component -- i.e. the output of earlier runs --
            // and keeps bare ones (a GenBank import's own features).
            //
            // Don't just assume that: reconcile against the document we got back.
            // An older server wipes bare annotations too, and trusting the
            // assumption left them in the list as ghosts -- still shown, still
            // checkable, but absent from the document, so they silently vanished
            // from the export. Keeping only what the document actually contains
            // means the list is honest whichever server is running. Checkbox
            // state is preserved for the ones that survive.
            const docAnnotationIds = new Set(
                (synbictDoc?.root?.sequenceAnnotations ?? []).map(sa => sa.persistentIdentity)
            );
            const survivors = get().sequenceAnnotations
                .filter(anno => !anno.isPart && docAnnotationIds.has(anno.id));

            set({
                sequenceAnnotations: produce(survivors, draft => {
                    fetchedAnnotations.forEach(anno => {
                        // skip duplicates
                        if (!draft.find(a => a.id == anno.id)) {
                            draft.push(anno)
                        }
                    });
                }),
                loadingSequenceAnnotations: false, 
                document: synbictDoc,
                isUriCleaned: true,
            });
        } catch (err) {
            const detail = err?.message || "The server encountered an error. A selected library may have failed to import — try removing it and re-importing.";
            showErrorNotification("Annotation Error", detail);
            set({ loadingSequenceAnnotations: false });
        } finally {
            set({ loadingSequenceAnnotions: false });
        }
    },

    /**
     * Drop every sequence annotation, both from the SBOL document and from the
     * candidate list. loadSequenceAnnotations appends to the list (it only skips
     * exact duplicates), so without this a second run against a different
     * library or algorithm piles its results on top of the first run's.
     *
     * Annotations are removed from the document with the same helper
     * exportDocument uses for disabled annotations, so the component, its
     * definition and its sequence go too -- not just the SequenceAnnotation.
     */
    clearSequenceAnnotations: () => {
        // Only what an analysis run produced -- the annotations that reference a
        // Component. Bare ones came with the uploaded file (a GenBank import's
        // own features) and are the user's data, so this button never touches
        // them; uncheck those individually to leave them out of the export.
        const runAnnotations = get().sequenceAnnotations.filter(anno => anno.isPart);
        mutateDocument(set, state => {
            runAnnotations.forEach(anno => {
                removeAnnotationWithDefinition(state.document.root, anno.id);
            });
        });
        set({ sequenceAnnotations: get().sequenceAnnotations.filter(anno => !anno.isPart) });
    },

    // ...createAsyncAdapter(set, "SequenceAnnotations", async () => {
    //     // fetch sequence annotations from API
    //     const fetchedAnnotations = await fetchAnnotateSequence(get().document.serializeXML()) ?? [] // get().sbolContent

    //     return {
    //         sequenceAnnotations: produce(get().sequenceAnnotations, draft => {
    //             fetchedAnnotations.forEach(anno => {
    //                 // skip duplicates
    //                 if (!draft.find(a => a.id == anno.id)) {
    //                     draft.push(anno)
    //                 }
    //             })
    //         })
    //     };
    // }),

    sequenceAnnotationActions: createSequenceAnnotationActions(set, get, state => state.sequenceAnnotations, {
        test: hasSequenceAnnotation,
        add: (...args) => {
            const index = addSequenceAnnotation(...args);

            set({
                sequenceAnnotations: produce(get().sequenceAnnotations, draft => {
                    args[0].forEach(anno => {
                        if (!draft.find(a => a.id == anno.id)) {
                            draft.push(anno)
                        }
                    });
                    draft[index].enabled = true
                }),
            });
        },
        remove: (...args) => {
            const index = removeSequenceAnnotation(...args);
            
                set({
                    sequenceAnnotations: produce(get().sequenceAnnotations, draft => {
                        args[0].forEach(anno => {
                            if (!draft.find(a => a.id == anno.id)) {
                                draft.push(anno)
                            }
                        });
                        draft[index].enabled = false
                    }),
                });
        },
    }),


    // Text Annotations
    textAnnotations: [],
    richDescriptionBuffer: null,
    ...createAsyncAdapter(set, "TextAnnotations", async () => {

        // fetch text annotations from API
        console.debug("Annotating this:\n" + get().document.root.description)
        try {
            var fetchedAnnos = await fetchAnnotateText(get().document.root.description)
        } catch(err) {
            console.error(err);
            return;
        }
        const newAnnotations = produce(get().textAnnotations, draft => {
            // loop through fetched annotations
            fetchedAnnos.forEach(anno => {
                const existingAnno = draft.find(a => a.id == anno.id)

                // new annnotation; add and move on
                if (!existingAnno) {
                    draft.push(anno)
                    return
                }

                // existing anotation; merge mentions
                anno.mentions.forEach(mention => {
                    // avoid intersecting mentions
                    if (!existingAnno.mentions.some(m => !((mention.end < m.start) || (m.end < mention.start))))
                        existingAnno.mentions.push(mention)
                })
            })
 
            // make sure each mention has a buffer patch
            draft.forEach(anno => {
                anno.mentions.forEach(mention => {
                    if (!mention.bufferPatch)
                        mention.bufferPatch = get().richDescriptionBuffer.createAlias(mention.start, mention.end, `[${mention.text}](${anno.id})`)
                })
            })           
        })

        return { textAnnotations: newAnnotations }
    }),

    textAnnotationActions: createTextAnnotationActions(set, get, state => state.textAnnotations, {
        test: hasTextAnnotation,
        add: addTextAnnotation,
        remove: removeTextAnnotation,
    }),

    toggleImportedLibraries: index => {
        // set(state.importedLibraries[index].enabled = !state.importedLibraries[index].enabled);  
        set(produce(state => {
            state.importedLibraries[index].enabled = !state.importedLibraries[index].enabled;
        }));
    },

    addImportedLibrary: library => {
        set(produce(state => {
            if (!state.importedLibraries.some(lib => lib.value === library.value))
                state.importedLibraries.push(library)
        }));
    },

    removeImportedLibrary: library => {
        set(produce(state => {
            state.importedLibraries = state.importedLibraries.filter(lib => lib.value !== library.value);
        }));
        deleteLibrary(library.value)
        forgetLibrary(library.value)
    },

    // Target Organisms
    addTargetOrganism: uri => {
        mutateDocument(set, state => {
            state.document.root.addTargetOrganism(uri)
        })
    },
    removeTargetOrganism: uri => {
        mutateDocument(set, state => {
            state.document.root.removeTargetOrganism(uri)
        })
    },

    // Proteins
    addProtein: uri => {
        mutateDocument(set, state => {
            state.document.root.addProtein(uri)
        })
    },
    removeProtein: uri => {
        mutateDocument(set, state => {
            state.document.root.removeProtein(uri)
        })
    },

    // Sources
    addSource: source => {
        mutateDocument(set, state => {
            state.document.root.addSource(source)
        })
    },
    removeSource: source => {
        mutateDocument(set, state => {
            state.document.root.removeSource(source)
        })
    },

    cleanSBOLDocument: async () => {
        //call clean doc
        try {
        const xml = get().document.serializeXML();

        const cleanedSBOL = await cleanSBOL(xml);
        if (!cleanedSBOL) return;

        const cleanedDoc = await createSBOLDocument(cleanedSBOL);

        set({
            sbolContent: cleanedSBOL,
            document: cleanedDoc,
            isUriCleaned: true
        });

    } catch (err) {
        console.error("SBOL clean failed:", err);
    }
    }
}))




/**
 * Sets the value of a deep property in the root object (usually a 
 * S2ComponentDefinition).
 *
 * @param {Function} set  Zustand setState
 * @param {string | string[]} path  Path to desired property within the root object
 */
function setRootProperty(set, path, value) {
    mutateDocument(set, state => {
        _.set(state.document.root, path, value)
    })
}


/**
 * Mutates the SBOL document while still triggering a state update in in
 * the store.
 *
 * @export
 * @param {Function} set  Zustand setState
 * @param {(state) => void} mutator  Function that mutates the document
 */
export function mutateDocument(set, mutator) {
    set(state => {
        //upon mutation, clean doc of old uris and set edited to true
        mutator?.(state);
        if (!state.isFileEdited) state.isFileEdited = true;
        return { document: state.document };
    });
}

export function mutateDocumentForDisplayID(set, mutator) {
    set(state => {
        mutator?.(state);
        return { document: state.document };
    });
}

export function mutateDocumentForName(set, mutator) {
    set(state => {
        mutator?.(state);
        return { document: state.document };
    });
}

export function mutateSequencePartLibrariesSelected(set, mutator) {
    set(state => {
        mutator(state);
        return { sequencePartLibrariesSelected: state.sequencePartLibrariesSelected };
    });
}

function createListAdapter(set, selector) {
    return {
        items: [],
        add: item => set(produce(draft => {
            selector(draft).items.push(item)
        })),
        remove: id => set(produce(draft => {
            selector(draft).items.splice(selector(draft).items.findIndex(item => item.id == id), 1)
        })),
    }
}

/**
 * Creates a load function which sets a boolean loading property when performing
 * asynchronous logic. Intended to be spread into the store.
 *
 * @param {Function} set  Zustand setState
 * @param {string} propertySuffix  e.g. Sbol => [loadSbol, loadingSbol]
 * @param {(...args) => Promise} loader  Asyncronous loader function. Can take any arguments and produces an
 * object that gets spread into the store once loaded.
 * @return {{ loading: boolean, load: (...args) => void }} 
 */
function createAsyncAdapter(set, propertySuffix, loader) {

    const loadingPropKey = "loading" + propertySuffix

    return {
        [loadingPropKey]: false,
        ["load" + propertySuffix]: async (...args) => {
            set({ [loadingPropKey]: true })
            try {
                const result = await loader?.(...args);
                set({
                    ...result,
                    [loadingPropKey]: false
                });
            } catch (err) {
                showErrorNotification("Upload Error", "Could not interpret file as SBOL document");
            } finally {
                set({ [loadingPropKey]: false });
            }             
        }
    }
}


/**
 * Hook that returns the load function and loading variable produced by
 * an async adapter.
 *
 * @export
 * @param {string} propertySuffix  e.g. Sbol => [loadSbol, loadingSbol]
 * @return {[Function, boolean]}  An array containing the load function and loading boolean, in that order.
 */
export function useAsyncLoader(propertySuffix) {
    const load = useStore(s => s["load" + propertySuffix])
    const loading = useStore(s => s["loading" + propertySuffix])
    return [load, loading]
}

/**
 * Creates a standard set of actions useful for manipulating annotations
 * in the store.
 *
 * @param {Function} set  Zustand setState
 * @param {Function} get  Zustand getState
 * @param {(state) => *} selector  Function that selects the annotation array from the store
 * @param {Object} documentActions  Set of actions that are needed for new annotations to interact
 * with the document model
 * @return {{ 
 *      getAnnotation: (id: string) => *,
 *      editAnnotation: (id: string, changes) => void,
 *      addAnnotation: (newAnnotation) => void,
 *      removeAnnotation: (id: string) => void,
 *      isActive: (id: string) => boolean,
 *      setActive: (id: string, value, boolean) => void,
 * }}  An object containing annotation actions intended to be kept in the store
 */
function createSequenceAnnotationActions(set, get, selector, { test, add, remove } = {}) {

    const getAnnotation = id => selector(get()).find(anno => anno.id == id)

    const isActive = id => test(get().sequenceAnnotations, id)
    const setActive = (id, value) => {
        mutateDocument(set, state => {
            // (value ? add : remove)(state.document.root, getAnnotation(id))
            (value ? add : remove)(get().sequenceAnnotations, id)
        })
    }

    return {
        getAnnotation,
        editAnnotation: (id, changes) => {
            // if it's active, we'll temporarily disable it
            const active = isActive(id)
            active && setActive(id, false)

            set(produce(draft => {
                const item = selector(draft).find(anno => anno.id == id)

                Object.keys(changes).forEach(key => {
                    item[key] = changes[key]
                })
            }))

            // then set it back as active after
            active && setActive(changes.id ?? id, true)
        },
        addAnnotation: newAnno => set(produce(draft => {
            selector(draft).push(newAnno)
        })),
        removeAnnotation: id => set(produce(draft => {
            const annoArr = selector(draft)
            annoArr.splice(annoArr.findIndex(anno => anno.id == id), 1)
        })),
        isActive,
        setActive,
    }
}

function createTextAnnotationActions(set, get, selector, { test, add, remove } = {}) {

    const getAnnotation = id => selector(get()).find(anno => anno.id == id)

    const isActive = id => test(get().document.root, id)
    const setActive = (id, value) => {
        mutateDocument(set, state => {
            (value ? add : remove)(state.document.root, getAnnotation(id))
        })
    }

    return {
        getAnnotation,
        editAnnotation: (id, changes) => {
            // if it's active, we'll temporarily disable it
            const active = isActive(id)
            active && setActive(id, false)

            set(produce(draft => {
                const item = selector(draft).find(anno => anno.id == id)

                Object.keys(changes).forEach(key => {
                    item[key] = changes[key]
                })
            }))

            // then set it back as active after
            active && setActive(changes.id ?? id, true)
        },
        addAnnotation: newAnno => set(produce(draft => {
            selector(draft).push(newAnno)
        })),
        removeAnnotation: id => set(produce(draft => {
            const annoArr = selector(draft)
            annoArr.splice(annoArr.findIndex(anno => anno.id == id), 1)
        })),
        isActive,
        setActive,
    }
}