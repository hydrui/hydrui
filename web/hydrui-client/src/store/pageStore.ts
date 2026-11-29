import { create } from "zustand";
import { persist } from "zustand/middleware";

import { FileMetadata, FileRelationshipPair, Page } from "@/api/types";
import { FileRelationship } from "@/constants/relationships";
import { client, useApiStore } from "@/store/apiStore";
import { useSearchStore } from "@/store/searchStore";
import { jsonStorage } from "@/store/storage";
import { isDemoMode } from "@/utils/modes";

import {
  SEARCH_PAGE_KEY,
  flattenHydrusPages,
  resolveStartupPage,
} from "./pageUtils";
import { usePreferencesStore } from "./preferencesStore";
import { useToastStore } from "./toastStore";

export { SEARCH_PAGE_KEY } from "./pageUtils";

export type PageType = "search" | "hydrus" | "virtual";

const EAGER_LOAD_PAGE_LIMIT = 50;

const areStringArraysEqual = (a: string[], b: string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const condenseLoadedFiles = (loadedFiles: FileMetadata[]) => {
  const denseFiles = Object.values(loadedFiles);
  const fileIdToIndex = new Map<number, number>();
  for (const [i, file] of denseFiles.entries()) {
    fileIdToIndex.set(file.file_id, i);
  }
  return {
    fileIds: denseFiles.map((file) => file.file_id),
    fileIdToIndex,
    loadedFiles: denseFiles,
    loadedFileCount: denseFiles.length,
    totalFileCount: denseFiles.length,
  };
};

let pendingSearchUpdate: Promise<void> | null = null;
let stopSupersededSearchLoad: (() => void) | null = null;

// Interface for virtual pages
export interface VirtualPage {
  name: string;
  fileIds: number[];
}

interface SelectionUpdateOptions {
  offerRestore?: boolean;
}

// Map of virtual page keys to their data
export type VirtualPages = Record<string, VirtualPage>;

// Interface for persisted state
interface PersistedState {
  virtualPages: VirtualPages;
  virtualPageKeys: string[];
  pages: Page[];
  activePageKey: string | null;
  pageType: PageType;
  pageName: string | null;
  selectedPageKeys: string[];
  alwaysEagerLoadPageKeys: string[];
  // Pages resumed past eagerLoadThreshold, remembered across reloads.
  eagerLoadPageKeys: string[];
  eagerLoadSearchTags: string[] | null;
}

interface MetadataLoadController {
  reprioritize: (fileIds: number[]) => void;
  demandFetchMetadata: (fileIds: number[]) => Promise<FileMetadata[]>;
  wakeup: () => void;
}

interface PageState extends PersistedState {
  fileIds: number[];
  fileIdToIndex: Map<number, number>;
  selectedFilesByPage: Record<string, number[]>;
  activeFileByPage: Record<string, number | null>;
  isLoadingFiles: boolean;
  isLoadingPaused: boolean;
  isLoadingAwake: boolean;
  loadedFiles: FileMetadata[];
  loadedFileCount: number;
  totalFileCount: number;
  error: string | null;
  lastRequestId: number;
  currentAbortController: AbortController | null;
  metadataLoadController: MetadataLoadController | null;
  startupInitialized: boolean;
  // Actions
  actions: {
    initializeStartup: () => Promise<void>;
    setPage: (pageKey: string, type: PageType) => Promise<void>;
    updatePageContents: (pageKey: string, type: PageType) => Promise<void>;
    refreshPage: (pageKey: string, type: PageType) => Promise<void>;
    fetchPages: () => Promise<void>;
    setSelectedPageKeys: (keys: string[]) => void;
    addSelectedPageKey: (key: string) => void;
    removeSelectedPageKey: (key: string) => void;
    setSelectedFiles: (
      pageKey: string,
      fileIds: number[],
      options?: SelectionUpdateOptions,
    ) => void;
    addSelectedFiles: (pageKey: string, fileIds: number[]) => void;
    clearSelectedFiles: (
      pageKey: string,
      options?: SelectionUpdateOptions,
    ) => void;
    setActiveFileId: (pageKey: string, fileId: number | null) => void;
    markActiveFileAsBetter: () => Promise<void>;
    archiveFiles: (fileIds: number[]) => Promise<void>;
    unarchiveFiles: (fileIds: number[]) => Promise<void>;
    deleteFiles: (fileIds: number[]) => Promise<void>;
    undeleteFiles: (fileIds: number[]) => Promise<void>;
    addFilesToPage: (
      pageKey: string,
      pageType: PageType,
      fileIds: number[],
    ) => Promise<void>;
    removeFilesFromPage: (
      pageKey: string,
      pageType: PageType,
      fileIds: number[],
    ) => Promise<void>;
    filterFilesFromView: (
      filter: (file: FileMetadata) => Promise<boolean>,
    ) => Promise<void>;
    sortFilesFromView: (
      comparator: (a: number, b: number) => number,
    ) => Promise<void>;
    refreshFileMetadata: (fileIds: number[]) => Promise<void>;
    updateFileNotes: (
      fileId: number,
      notes: Record<string, string>,
      noteNamesToDelete: string[],
    ) => void;
    cancelCurrentPageLoad: () => void;
    addFilesToView: (fileIds: number[]) => Promise<void>;
    removeFilesFromView: (fileIds: number[]) => void;
    addVirtualPage: (pageKey: string, page: VirtualPage) => void;
    removeVirtualPage: (pageKey: string) => void;
    updateVirtualPage: (
      pageKey: string,
      updates: Partial<VirtualPage>,
    ) => Promise<void>;
    setIsLoadingPaused: (isLoadingPaused: boolean) => void;
    addEagerLoadPageKey: (pageKey: string) => void;
    removeEagerLoadPageKey: (pageKey: string) => void;
  };
}

export const usePageActions = () => usePageStore((state) => state.actions);

export const usePageStore = create<PageState>()(
  persist(
    (set, get) => {
      const selectionRestoreToastIds = new Map<string, string>();

      const selectionsEqual = (a: number[], b: number[]) =>
        a === b ||
        (a.length === b.length && a.every((fileId, i) => fileId === b[i]));

      const offerSelectionRestore = (
        pageKey: string,
        previousFileIds: number[],
        previousActiveFileId: number | null,
        wasCleared: boolean,
      ) => {
        const { addToast, removeToast } = useToastStore.getState().actions;
        const previousToastId = selectionRestoreToastIds.get(pageKey);
        if (previousToastId) removeToast(previousToastId);

        let toastId = "";
        const dismiss = () => {
          removeToast(toastId);
          if (selectionRestoreToastIds.get(pageKey) === toastId) {
            selectionRestoreToastIds.delete(pageKey);
          }
        };
        toastId = addToast(
          `${wasCleared ? "Cleared" : "Replaced"} selection of ${previousFileIds.length} files.`,
          "info",
          {
            actions: [
              {
                label: "Restore",
                variant: "primary",
                callback: () => {
                  get().actions.setSelectedFiles(pageKey, previousFileIds, {
                    offerRestore: false,
                  });
                  get().actions.setActiveFileId(pageKey, previousActiveFileId);
                  dismiss();
                },
              },
              {
                label: "Dismiss",
                variant: "muted",
                callback: dismiss,
              },
            ],
          },
        );
        selectionRestoreToastIds.set(pageKey, toastId);
      };

      const getRealizedFile = async (fileId: number) => {
        const { loadedFiles, fileIdToIndex, metadataLoadController } = get();
        if (metadataLoadController) {
          return (
            await metadataLoadController.demandFetchMetadata([fileId])
          )[0];
        } else {
          const index = fileIdToIndex.get(fileId);
          if (index === undefined) {
            return;
          }
          return loadedFiles[index];
        }
      };

      const pauseWait = (wakeupRef: { value: () => void }) => {
        if (get().isLoadingAwake) {
          set({ isLoadingAwake: false });
        }
        return new Promise<void>((resolve) => {
          wakeupRef.value = () => {
            wakeupRef.value = () => {};
            resolve();
          };
        });
      };

      const stopActiveMetadataLoad = (
        update: (state: PageState) => Partial<PageState>,
      ): number => {
        const { currentAbortController, metadataLoadController } = get();
        let nextRequestId = 0;
        set((state) => {
          nextRequestId = state.lastRequestId + 1;
          return {
            isLoadingPaused: false,
            lastRequestId: nextRequestId,
            currentAbortController: null,
            metadataLoadController: null,
            ...update(state),
          };
        });
        metadataLoadController?.wakeup();
        currentAbortController?.abort();
        return nextRequestId;
      };

      const stopCurrentLoadAndCondense = () => {
        stopActiveMetadataLoad((state) => {
          if (!state.isLoadingFiles) {
            return { isLoadingAwake: false };
          }
          return {
            ...(state.metadataLoadController !== null
              ? condenseLoadedFiles(state.loadedFiles)
              : {}),
            isLoadingFiles: false,
            isLoadingAwake: false,
          };
        });
      };
      stopSupersededSearchLoad = stopCurrentLoadAndCondense;

      const isPageEagerLoadRemembered = (state: PageState, pageKey: string) => {
        if (!state.eagerLoadPageKeys.includes(pageKey)) {
          return false;
        }
        if (pageKey !== SEARCH_PAGE_KEY) {
          return true;
        }
        const { searchedTags } = useSearchStore.getState();
        const rememberedTags = state.eagerLoadSearchTags ?? null;
        return (
          rememberedTags !== null &&
          searchedTags !== null &&
          areStringArraysEqual(rememberedTags, searchedTags)
        );
      };

      // Helper function to update state with file IDs
      const updateWithFileIds = async (
        fileIds: number[],
        pageKey: string,
        requestId: number,
      ) => {
        const state = get();
        const CHUNK_SIZE = 256;

        // Only update if this is still the active page and request.
        if (
          state.activePageKey !== pageKey ||
          state.lastRequestId !== requestId
        ) {
          return;
        }

        // Abort any existing request
        if (state.currentAbortController) {
          state.currentAbortController.abort();
        }

        if (fileIds.length === 0) {
          set({
            error: null,
            isLoadingFiles: false,
            isLoadingPaused: false,
            isLoadingAwake: false,
            fileIds: [],
            fileIdToIndex: new Map(),
            loadedFiles: [],
            loadedFileCount: 0,
            totalFileCount: 0,
            currentAbortController: null,
            metadataLoadController: null,
          });
          return;
        }

        const { eagerLoadThreshold, eagerLoadUpToThreshold } =
          usePreferencesStore.getState();
        const threshold = Math.max(0, eagerLoadThreshold);
        const shouldLimitEagerLoad =
          fileIds.length > threshold &&
          !state.alwaysEagerLoadPageKeys.includes(pageKey) &&
          !isPageEagerLoadRemembered(state, pageKey);
        const startPaused =
          shouldLimitEagerLoad && (!eagerLoadUpToThreshold || threshold === 0);
        const splitAt =
          shouldLimitEagerLoad && !startPaused && threshold % CHUNK_SIZE !== 0
            ? threshold
            : null;

        const wakeupRef = { value: () => {} };
        const demandSet = new Set<number[]>();
        const fileIdChunks: number[][] = [];
        const fileIdToChunk = new Map<number, number[]>();
        const fileIdToIndex = new Map<number, number>();
        const chunkToPromise = new Map<
          number[],
          [Promise<void>, () => void, (reason: unknown) => void]
        >();
        for (let i = 0; i < fileIds.length; ) {
          let end = Math.min(i + CHUNK_SIZE, fileIds.length);
          if (splitAt !== null && i < splitAt && end > splitAt) {
            end = splitAt;
          }
          const chunk = fileIds.slice(i, end);
          for (const [j, fileId] of chunk.entries()) {
            fileIdToChunk.set(fileId, chunk);
            fileIdToIndex.set(fileId, i + j);
          }
          let promiseFn: [() => void, (reason: unknown) => void];
          const promise = new Promise<void>((resolve, reject) => {
            promiseFn = [resolve, reject];
          });
          chunkToPromise.set(chunk, [promise, promiseFn![0], promiseFn![1]]);
          fileIdChunks.push(chunk);
          i = end;
          // In extremely huge pages, yield periodically.
          // The map will get pretty intense.
          if (fileIdChunks.length % 100 === 0) {
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          if (
            get().activePageKey !== pageKey ||
            get().lastRequestId !== requestId
          ) {
            return;
          }
        }
        const rejectUnfulfilledPromises = (reason: unknown) => {
          for (const [, [promise, , reject]] of chunkToPromise) {
            promise.catch(() => {});
            reject(reason);
          }
        };
        const reprioritizeChunks = (chunks: Set<number[]>) => {
          const chunkList = [...chunks].filter(
            // Only add chunks that are not already loaded!
            (chunk) => fileIdChunks.indexOf(chunk) !== -1,
          );
          for (const chunk of chunkList) {
            demandSet.add(chunk);
          }
          fileIdChunks.splice(
            0,
            fileIdChunks.length,
            ...[
              ...chunkList,
              ...fileIdChunks.filter((chunk) => !chunks.has(chunk)),
            ],
          );
          if (demandSet.size > 0) {
            wakeupRef.value();
          }
        };
        const getChunksForFileIDs = (fileIds: number[]) => {
          const chunks = new Set<number[]>();
          for (const fileId of fileIds) {
            const chunk = fileIdToChunk.get(fileId);
            if (chunk) {
              chunks.add(chunk);
            }
          }
          return chunks;
        };
        const waitForChunks = async (chunks: Set<number[]>) => {
          const { addToast, removeToast } = useToastStore.getState().actions;
          let cancel: ((reason: unknown) => void) | undefined = undefined;
          const toastId = addToast(
            "An interactive action is blocked on loading metadata. Please wait...",
            "info",
            {
              duration: false,
              actions: [
                {
                  label: "Cancel",
                  variant: "danger",
                  callback: () => {
                    cancel?.(new Error("Canceled"));
                    removeToast(toastId);
                  },
                },
              ],
            },
          );
          try {
            await new Promise((resolve, reject) => {
              cancel = reject;
              Promise.all(
                [...chunks]
                  .map((chunk) => chunkToPromise.get(chunk))
                  .filter((n) => n !== undefined)
                  .map(([promise]) => promise),
              ).then(resolve, reject);
            });
          } finally {
            removeToast(toastId);
          }
          return;
        };
        const requestLoadedFiles: FileMetadata[] = [];
        const getRealizedFiles = (fileIds: number[]) => {
          const state = get();
          const isCurrentRequest =
            state.activePageKey === pageKey &&
            state.lastRequestId === requestId;
          return fileIds.map((fileId) => {
            const index = fileIdToIndex.get(fileId);
            if (index === undefined) {
              throw new Error(
                `File ID not in page: ${fileId}. This is likely a bug.`,
              );
            }
            const stateIndex = isCurrentRequest
              ? state.fileIdToIndex.get(fileId)
              : undefined;
            const loadedFile =
              (stateIndex !== undefined
                ? state.loadedFiles[stateIndex]
                : undefined) ?? requestLoadedFiles[index];
            if (!loadedFile) {
              throw new Error(
                `File ID unexpectedly unrealized: ${fileId}. This is likely a bug.`,
              );
            }
            return loadedFile;
          });
        };

        // AbortController isn't supported in Servo yet. It's not critical, so just ignore it.
        // An on-going page load can still be cancelled, just not as quickly.
        let abortController: AbortController | null = null;
        if (typeof AbortController !== "undefined") {
          abortController = new AbortController();
        }
        let loadedFileCount = 0;
        let processedFileCount = 0;
        let hasAutoPaused = startPaused || !shouldLimitEagerLoad;
        set({
          error: null,
          fileIds,
          fileIdToIndex,
          isLoadingFiles: true,
          isLoadingPaused: startPaused,
          isLoadingAwake: !startPaused,
          loadedFiles: requestLoadedFiles,
          loadedFileCount,
          totalFileCount: fileIds.length,
          currentAbortController: abortController,
          metadataLoadController: {
            reprioritize: (fileIds) => {
              const chunks = getChunksForFileIDs(fileIds);
              reprioritizeChunks(chunks);
            },
            demandFetchMetadata: async (fileIds) => {
              const chunks = getChunksForFileIDs(fileIds);
              reprioritizeChunks(chunks);
              await waitForChunks(chunks);
              return getRealizedFiles(fileIds);
            },
            wakeup: () => {
              wakeupRef.value();
            },
          },
        });

        try {
          // Process files in chunks
          while (fileIdChunks.length > 0) {
            if (
              get().lastRequestId !== requestId ||
              get().activePageKey !== pageKey
            ) {
              return;
            }

            if (
              demandSet.size === 0 &&
              !hasAutoPaused &&
              !get().isLoadingPaused &&
              processedFileCount >= threshold
            ) {
              hasAutoPaused = true;
              set({ isLoadingPaused: true });
            }

            while (demandSet.size === 0 && get().isLoadingPaused) {
              await pauseWait(wakeupRef);
              if (
                get().lastRequestId !== requestId ||
                get().activePageKey !== pageKey
              ) {
                return;
              }
              if (!get().isLoadingPaused) {
                hasAutoPaused = true;
              }
            }

            const chunk = fileIdChunks.shift();
            if (!chunk) {
              break;
            }
            if (!get().isLoadingAwake) {
              set({ isLoadingAwake: true });
            }

            const [, resolve] = chunkToPromise.get(chunk) ?? [];
            if (!resolve) {
              throw new Error(
                "Chunk promise has disappeared! Metadata refresh state is corrupted. This is a bug.",
              );
            }
            const response = await client.getFileMetadata(
              chunk,
              abortController?.signal,
            );

            // Check if this is still the current request
            if (
              get().lastRequestId !== requestId ||
              get().activePageKey !== pageKey
            ) {
              return;
            }

            for (const file of response.metadata) {
              const index = fileIdToIndex.get(file.file_id);
              if (index === undefined) {
                console.warn(
                  `Hydrus returned unexpected file ID ${file.file_id}`,
                );
                continue;
              }
              requestLoadedFiles[index] = file;
            }

            // Resolve promise
            resolve();
            chunkToPromise.delete(chunk);
            demandSet.delete(chunk);

            // Update progress
            processedFileCount += chunk.length;
            loadedFileCount += response.metadata.length;
            set((state) => {
              // For performance reasons, we re-use the same loadedFiles array.
              // This is a potential footgun, since it means that the new state
              // is referentially equal to the old state.
              const loadedFiles = state.loadedFiles;
              if (loadedFiles !== requestLoadedFiles) {
                for (const file of response.metadata) {
                  const index = fileIdToIndex.get(file.file_id);
                  if (index !== undefined) {
                    loadedFiles[index] = file;
                  }
                }
              }
              return {
                loadedFiles,
                loadedFileCount,
              };
            });
          }

          // Only update if we're still on the same page and this is the most recent request
          if (
            get().activePageKey !== pageKey ||
            get().lastRequestId !== requestId
          )
            return;
          set((state) => ({
            ...(loadedFileCount < fileIds.length
              ? condenseLoadedFiles(state.loadedFiles)
              : {}),
            isLoadingFiles: false,
            isLoadingPaused: false,
            isLoadingAwake: false,
            currentAbortController: null,
            metadataLoadController: null,
          }));
        } catch (error: unknown) {
          // Only update error if it wasn't due to abort
          rejectUnfulfilledPromises(error);
          if (
            get().activePageKey !== pageKey ||
            get().lastRequestId !== requestId
          )
            return;
          if (error instanceof Error && error.name !== "AbortError") {
            console.error("Failed to load file metadata:", error);
            set((state) => ({
              ...condenseLoadedFiles(state.loadedFiles),
              error: "Failed to load file data",
              isLoadingFiles: false,
              isLoadingPaused: false,
              isLoadingAwake: false,
              currentAbortController: null,
              metadataLoadController: null,
            }));
          }
        } finally {
          rejectUnfulfilledPromises(new Error("Aborted"));
        }
      };

      const activatePage = async (
        pageKey: string,
        type: PageType,
        refreshPages: boolean,
      ) => {
        // Validate virtual page exists if type is virtual
        if (type === "virtual" && !get().virtualPages[pageKey]) {
          set({ error: "Virtual page not found" });
          return;
        }

        stopActiveMetadataLoad((state) => ({
          fileIds: [],
          fileIdToIndex: new Map(),
          activePageKey: pageKey,
          pageType: type,
          error: null,
          isLoadingFiles: true,
          isLoadingAwake: true,
          loadedFiles: [],
          loadedFileCount: 0,
          totalFileCount: 0,
          selectedPageKeys: state.selectedPageKeys.includes(pageKey)
            ? state.selectedPageKeys
            : [pageKey],
        }));

        try {
          await get().actions.updatePageContents(pageKey, type);
          // Refresh pages to keep the tab list up to date after user navigation.
          if (refreshPages && type !== "virtual") {
            await get().actions.fetchPages();
          }
        } catch (error) {
          console.error("Failed to load page:", error);
          if (get().activePageKey === pageKey) {
            set((state) => ({
              ...(state.isLoadingFiles
                ? condenseLoadedFiles(state.loadedFiles)
                : {}),
              error: "Failed to load page data",
              isLoadingFiles: false,
              isLoadingPaused: false,
              isLoadingAwake: false,
            }));
          }
        }
      };

      const reportPageListError = () => {
        useToastStore
          .getState()
          .actions.addToast(
            "Failed to refresh Hydrus pages; using cached tabs.",
            "warning",
          );
      };

      return {
        // Initial state
        activePageKey: SEARCH_PAGE_KEY,
        pageType: "search" as PageType,
        pageName: null,
        pages: [],
        virtualPages: {},
        virtualPageKeys: [],
        selectedPageKeys: [],
        fileIds: [],
        fileIdToIndex: new Map(),
        selectedFilesByPage: {},
        activeFileByPage: {},
        isLoadingFiles: false,
        isLoadingPaused: false,
        isLoadingAwake: false,
        loadedFiles: [],
        loadedFileCount: 0,
        totalFileCount: 0,
        error: null,
        lastRequestId: 0,
        currentAbortController: null,
        metadataLoadController: null,
        startupInitialized: false,
        alwaysEagerLoadPageKeys: [],
        eagerLoadPageKeys: [],
        eagerLoadSearchTags: null,

        actions: {
          initializeStartup: async () => {
            if (get().startupInitialized) {
              return;
            }
            // Lock initialization before starting any requests. This also keeps
            // React's development-mode effect replay from issuing two searches.
            set({ startupInitialized: true });

            const preferences = usePreferencesStore.getState();
            const searchStore = useSearchStore.getState();
            const startupSearchTags =
              preferences.startupSearchMode === "specific"
                ? preferences.startupSearchTags
                : searchStore.searchTags;
            const searchPromise = searchStore.actions.initializeSearch(
              startupSearchTags,
              preferences.searchOnStartup,
            );

            try {
              const response = await client.getPages();
              const pages = response.pages.pages ?? [];
              const lastPage = get();
              const firstSelectablePage = flattenHydrusPages(pages)[0];
              set({ pages });

              const startupPage =
                isDemoMode &&
                preferences.startupTabMode === "last" &&
                lastPage.activePageKey === SEARCH_PAGE_KEY &&
                firstSelectablePage
                  ? {
                      pageKey: firstSelectablePage.key,
                      pageType: "hydrus" as const,
                    }
                  : resolveStartupPage({
                      startupPageKey:
                        preferences.startupTabMode === "specific"
                          ? preferences.startupPageKey
                          : null,
                      lastPageKey: lastPage.activePageKey,
                      lastPageType: lastPage.pageType,
                      pages,
                      virtualPageKeys: lastPage.virtualPageKeys,
                    });

              await activatePage(
                startupPage.pageKey,
                startupPage.pageType,
                false,
              );
            } catch (error) {
              console.error("Failed to initialize pages:", error);
              reportPageListError();
              const lastPage = get();
              const startupPage = resolveStartupPage({
                startupPageKey:
                  preferences.startupTabMode === "specific"
                    ? preferences.startupPageKey
                    : null,
                lastPageKey: lastPage.activePageKey,
                lastPageType: lastPage.pageType,
                pages: lastPage.pages,
                virtualPageKeys: lastPage.virtualPageKeys.filter(
                  (pageKey) => lastPage.virtualPages[pageKey] !== undefined,
                ),
              });
              await activatePage(
                startupPage.pageKey,
                startupPage.pageType,
                false,
              );
            }

            await searchPromise;
          },

          fetchPages: async () => {
            try {
              const response = await client.getPages();
              const pages = response.pages.pages ?? [];
              const firstSelectablePage = flattenHydrusPages(pages)[0];

              set({ pages });

              // If we don't have an active page yet, use the first API page or the search page
              const { activePageKey } = get();
              if (!activePageKey && firstSelectablePage) {
                await get().actions.setPage(firstSelectablePage.key, "hydrus");
              } else if (!activePageKey) {
                await get().actions.setPage(SEARCH_PAGE_KEY, "search");
              }
            } catch (error) {
              console.error("Failed to fetch pages:", error);
              reportPageListError();
            }
          },

          updatePageContents: async (pageKey: string, type: PageType) => {
            // Only update if we're on the same page.
            if (get().activePageKey !== pageKey) return;

            const requestId = stopActiveMetadataLoad((state) => ({
              ...(state.metadataLoadController !== null
                ? condenseLoadedFiles(state.loadedFiles)
                : {}),
              ...(type === "hydrus"
                ? {
                    isLoadingFiles: true,
                    isLoadingAwake: true,
                  }
                : {}),
            }));

            try {
              // Get the source of files based on page type
              switch (type) {
                case "hydrus": {
                  const pageInfo = await client.getPageInfo(pageKey);
                  // Only update if this is still the active page and request
                  if (
                    get().activePageKey !== pageKey ||
                    get().lastRequestId !== requestId
                  ) {
                    return;
                  }
                  set({
                    pageName: pageInfo.page_info.name,
                  });
                  const fileIds = pageInfo.page_info.media?.hash_ids || [];
                  await updateWithFileIds(fileIds, pageKey, requestId);
                  break;
                }

                case "search": {
                  set({ pageName: "Search" });
                  const fileIds = useSearchStore.getState().searchResults;
                  set({
                    isLoadingFiles: fileIds.length > 0,
                    isLoadingAwake: fileIds.length > 0,
                  });
                  await updateWithFileIds(fileIds, pageKey, requestId);
                  break;
                }

                case "virtual": {
                  const virtualPage = get().virtualPages[pageKey];
                  if (!virtualPage) {
                    set({
                      error: "Virtual page not found",
                      isLoadingFiles: false,
                      isLoadingPaused: false,
                      isLoadingAwake: false,
                    });
                    return;
                  }
                  set({
                    pageName: virtualPage.name,
                  });
                  await updateWithFileIds(
                    virtualPage.fileIds,
                    pageKey,
                    requestId,
                  );
                  break;
                }
              }
            } catch (error) {
              console.error("Failed to update page contents:", error);
              // Only update error if this is still the active page and request.
              if (
                get().activePageKey === pageKey &&
                get().lastRequestId === requestId
              ) {
                set((state) => ({
                  ...(state.isLoadingFiles
                    ? condenseLoadedFiles(state.loadedFiles)
                    : {}),
                  error: "Failed to load page data",
                  isLoadingFiles: false,
                  isLoadingPaused: false,
                  isLoadingAwake: false,
                  currentAbortController: null,
                  metadataLoadController: null,
                }));
              }
            }
          },

          refreshPage: async (pageKey: string, type: PageType) => {
            switch (type) {
              case "search": {
                if (
                  pageKey !== SEARCH_PAGE_KEY ||
                  get().activePageKey !== pageKey
                ) {
                  return;
                }
                // Preserve manually uploaded files on the search tab when no query is active.
                const { searchedTags, searchResults, searchTags } =
                  useSearchStore.getState();
                const refreshTags =
                  searchedTags ??
                  (searchResults.length === 0 && searchTags.length > 0
                    ? searchTags
                    : null);
                if (refreshTags === null) {
                  break;
                }
                const prevUpdate = pendingSearchUpdate;
                await useSearchStore
                  .getState()
                  .actions.performSearch(refreshTags);
                if (pendingSearchUpdate && pendingSearchUpdate !== prevUpdate) {
                  await pendingSearchUpdate;
                }
                return;
              }
              case "hydrus": {
                const isActive = get().activePageKey === pageKey;
                const refreshRequestId = isActive
                  ? stopActiveMetadataLoad((state) => ({
                      ...(state.metadataLoadController !== null
                        ? condenseLoadedFiles(state.loadedFiles)
                        : {}),
                      isLoadingFiles: true,
                      isLoadingAwake: true,
                    }))
                  : null;
                try {
                  await client.refreshPage(pageKey);

                  // Wait for page to be ready
                  for (let i = 0; i < 30; i++) {
                    if (
                      refreshRequestId !== null &&
                      (get().activePageKey !== pageKey ||
                        get().lastRequestId !== refreshRequestId)
                    ) {
                      return;
                    }
                    const pageInfo = await client.getPageInfo(pageKey);
                    if (pageInfo.page_info.page_state === 0) {
                      break;
                    }
                    await new Promise((resolve) =>
                      setTimeout(resolve, i < 5 ? 1000 : 5000),
                    );
                  }
                } catch (error) {
                  console.error("Failed to refresh page:", error);
                  if (
                    refreshRequestId !== null &&
                    get().activePageKey === pageKey &&
                    get().lastRequestId === refreshRequestId
                  ) {
                    set((state) => ({
                      ...(state.isLoadingFiles
                        ? condenseLoadedFiles(state.loadedFiles)
                        : {}),
                      error: "Failed to load page data",
                      isLoadingFiles: false,
                      isLoadingPaused: false,
                      isLoadingAwake: false,
                    }));
                  }
                  return;
                }
                if (
                  refreshRequestId !== null &&
                  (get().activePageKey !== pageKey ||
                    get().lastRequestId !== refreshRequestId)
                ) {
                  return;
                }
                break;
              }
            }

            await get().actions.updatePageContents(pageKey, type);
          },

          cancelCurrentPageLoad: () => {
            useSearchStore.getState().cancelSearch?.();
            stopCurrentLoadAndCondense();
          },

          addFilesToView: async (fileIds: number[]) => {
            const state = get();
            const currentFileIds = new Set(state.fileIds);

            // Filter out file IDs that are already in view
            const newFileIds = fileIds.filter((id) => !currentFileIds.has(id));
            if (newFileIds.length === 0) return;

            try {
              // Fetch metadata for new files
              const metadata = await client.getFileMetadata(newFileIds);

              const fileIdToIndex = new Map(state.fileIdToIndex);
              for (const [i, fileId] of newFileIds.entries()) {
                fileIdToIndex.set(fileId, i + state.fileIds.length);
              }

              set((state) => ({
                fileIds: [...state.fileIds, ...newFileIds],
                fileIdToIndex,
                isLoadingFiles: false,
                isLoadingAwake: false,
                loadedFiles: [...state.loadedFiles, ...metadata.metadata],
                loadedFileCount: state.loadedFileCount + newFileIds.length,
              }));
            } catch (error) {
              console.error("Failed to fetch metadata for new files:", error);
              set({
                error: "Failed to load new file metadata",
                isLoadingFiles: false,
                isLoadingAwake: false,
              });
            }
          },

          removeFilesFromView: (fileIdsToRemove: number[]) => {
            set((state) => {
              if (state.isLoadingFiles) {
                return {};
              }
              const fileIds = state.fileIds.filter(
                (id) => !fileIdsToRemove.includes(id),
              );
              const loadedFiles = state.loadedFiles.filter(
                (file) => !fileIdsToRemove.includes(file.file_id),
              );
              const fileIdToIndex = new Map<number, number>();
              for (const [i, fileId] of fileIds.entries()) {
                fileIdToIndex.set(fileId, i);
              }
              const totalFileCount = loadedFiles.length;
              const loadedFileCount = loadedFiles.length;
              return {
                fileIds: state.fileIds.filter(
                  (id) => !fileIdsToRemove.includes(id),
                ),
                loadedFiles,
                loadedFileCount,
                totalFileCount,
                fileIdToIndex,
              };
            });
          },

          setPage: async (pageKey: string, type: PageType) =>
            activatePage(pageKey, type, true),

          setSelectedPageKeys: (keys: string[]) => {
            set({ selectedPageKeys: keys });
          },

          addSelectedPageKey: (key: string) => {
            set((state) => ({
              selectedPageKeys: [...state.selectedPageKeys, key],
            }));
          },

          removeSelectedPageKey: (key: string) => {
            set((state) => ({
              selectedPageKeys: state.selectedPageKeys.filter((k) => k !== key),
            }));
          },

          setSelectedFiles: (
            pageKey: string,
            fileIds: number[],
            { offerRestore = true } = {},
          ) => {
            const previousFileIds = get().selectedFilesByPage[pageKey] || [];
            if (selectionsEqual(previousFileIds, fileIds)) return;
            if (offerRestore && previousFileIds.length > 10) {
              offerSelectionRestore(
                pageKey,
                previousFileIds,
                get().activeFileByPage[pageKey] ?? null,
                fileIds.length === 0,
              );
            }
            set((state) => ({
              selectedFilesByPage: {
                ...state.selectedFilesByPage,
                [pageKey]: fileIds,
              },
            }));
          },

          addSelectedFiles: (pageKey: string, fileIds: number[]) => {
            set((state) => ({
              selectedFilesByPage: {
                ...state.selectedFilesByPage,
                [pageKey]: [
                  ...new Set([
                    ...(state.selectedFilesByPage[pageKey] || []),
                    ...fileIds,
                  ]),
                ],
              },
            }));
          },

          clearSelectedFiles: (
            pageKey: string,
            { offerRestore = true } = {},
          ) => {
            const previousFileIds = get().selectedFilesByPage[pageKey] || [];
            if (previousFileIds.length === 0) return;
            if (offerRestore && previousFileIds.length > 10) {
              offerSelectionRestore(
                pageKey,
                previousFileIds,
                get().activeFileByPage[pageKey] ?? null,
                true,
              );
            }
            set((state) => {
              const newSelectedFiles = { ...state.selectedFilesByPage };
              delete newSelectedFiles[pageKey];
              return { selectedFilesByPage: newSelectedFiles };
            });
          },

          setActiveFileId: (pageKey: string, fileId: number | null) => {
            set((state) => ({
              activeFileByPage: {
                ...state.activeFileByPage,
                [pageKey]: fileId,
              },
            }));
          },

          addVirtualPage: (pageKey: string, page: VirtualPage) => {
            set((state) => ({
              virtualPages: {
                ...state.virtualPages,
                [pageKey]: page,
              },
              virtualPageKeys: [...state.virtualPageKeys, pageKey],
            }));
          },

          removeVirtualPage: (pageKey: string) => {
            set((state) => {
              const newVirtualPages = { ...state.virtualPages };
              delete newVirtualPages[pageKey];

              // If this was the active page, switch to search
              if (
                state.activePageKey === pageKey &&
                state.pageType === "virtual"
              ) {
                get().actions.setPage(SEARCH_PAGE_KEY, "search");
              }

              return {
                virtualPages: newVirtualPages,
                virtualPageKeys: state.virtualPageKeys.filter(
                  (key) => key !== pageKey,
                ),
                alwaysEagerLoadPageKeys: state.alwaysEagerLoadPageKeys.filter(
                  (key) => key !== pageKey,
                ),
                eagerLoadPageKeys: state.eagerLoadPageKeys.filter(
                  (key) => key !== pageKey,
                ),
              };
            });
          },

          updateVirtualPage: async (
            pageKey: string,
            updates: Partial<VirtualPage>,
          ) => {
            const state = get();
            const currentPage = state.virtualPages[pageKey];
            if (!currentPage) return;

            const updatedPage = {
              ...currentPage,
              ...updates,
            };

            set((state) => ({
              virtualPages: {
                ...state.virtualPages,
                [pageKey]: updatedPage,
              },
            }));
          },

          refreshFileMetadata: async (fileIds: number[]) => {
            try {
              const response = await client.getFileMetadata(fileIds);
              if (response.metadata.length > 0) {
                set((state) => ({
                  loadedFiles: state.loadedFiles.map((file) => {
                    const updatedFile = response.metadata.find(
                      (m) => m.file_id === file.file_id,
                    );
                    return updatedFile || file;
                  }),
                }));
              }
            } catch (error) {
              console.error("Failed to refresh file metadata:", error);
            }
          },

          updateFileNotes: (fileId, notes, noteNamesToDelete) => {
            set((state) => ({
              loadedFiles: state.loadedFiles.map((file) => {
                if (!file || file.file_id !== fileId) return file;

                const updatedNotes = { ...file.notes };
                for (const name of noteNamesToDelete) {
                  delete updatedNotes[name];
                }
                Object.assign(updatedNotes, notes);

                return { ...file, notes: updatedNotes };
              }),
            }));
          },

          markActiveFileAsBetter: async () => {
            const activePageKey = get().activePageKey;
            if (!activePageKey) return;
            const activeFileId = get().activeFileByPage[activePageKey];
            if (!activeFileId) return;
            const relationships: FileRelationshipPair[] = [];
            const activeFileHash = (await getRealizedFile(activeFileId))?.hash;
            if (!activeFileHash) return;
            const selectedFileIds = get().selectedFilesByPage[activePageKey];
            if (!selectedFileIds) return;
            for (const selectedFileId of selectedFileIds) {
              const selectedFileHash = (await getRealizedFile(selectedFileId))
                ?.hash;
              if (!selectedFileHash) continue;
              if (selectedFileHash === activeFileHash) continue;
              relationships.push({
                hash_a: activeFileHash,
                hash_b: selectedFileHash,
                relationship: FileRelationship.A_BETTER,
                do_default_content_merge: true,
              });
            }
            await client.setFileRelationships({ relationships });
            await get().actions.refreshFileMetadata(selectedFileIds);
          },

          archiveFiles: async (file_ids: number[]) => {
            await client.archiveFiles({ file_ids });
            await get().actions.refreshFileMetadata(file_ids);
          },

          unarchiveFiles: async (file_ids: number[]) => {
            await client.unarchiveFiles({ file_ids });
            await get().actions.refreshFileMetadata(file_ids);
          },

          deleteFiles: async (file_ids: number[]) => {
            await client.deleteFiles({ file_ids });
            await get().actions.refreshFileMetadata(file_ids);
          },

          undeleteFiles: async (file_ids: number[]) => {
            await client.undeleteFiles({ file_ids });
            await get().actions.refreshFileMetadata(file_ids);
          },

          addFilesToPage: async (
            pageKey: string,
            pageType: PageType,
            fileIds: number[],
          ) => {
            switch (pageType) {
              case "search": {
                useSearchStore.setState((state) => {
                  const currentFileIds = new Set(state.searchResults);
                  const newFileIds = fileIds.filter(
                    (id) => !currentFileIds.has(id),
                  );
                  if (newFileIds.length === 0) {
                    return state;
                  }
                  return {
                    searchResults: [...state.searchResults, ...newFileIds],
                  };
                });
                await get().actions.updatePageContents(
                  SEARCH_PAGE_KEY,
                  "search",
                );
                break;
              }
              case "hydrus": {
                await client.addFiles({
                  file_ids: fileIds,
                  page_key: pageKey,
                });
                await get().actions.updatePageContents(pageKey, "hydrus");
                break;
              }
              case "virtual": {
                set((state) => {
                  if (!state.virtualPages[pageKey]) {
                    console.warn(
                      `Tried to add files to invalid page: ${pageKey}`,
                    );
                    return {};
                  }
                  const currentFileIds = new Set(
                    state.virtualPages[pageKey]?.fileIds,
                  );
                  const newFileIds = fileIds.filter(
                    (id) => !currentFileIds.has(id),
                  );
                  return {
                    virtualPages: {
                      ...state.virtualPages,
                      [pageKey]: {
                        ...state.virtualPages[pageKey],
                        fileIds: [
                          ...(state.virtualPages[pageKey]?.fileIds ?? []),
                          ...newFileIds,
                        ],
                      },
                    },
                  };
                });
                await get().actions.updatePageContents(pageKey, "virtual");
                break;
              }
            }
          },

          removeFilesFromPage: async (
            pageKey: string,
            pageType: PageType,
            fileIds: number[],
          ) => {
            switch (pageType) {
              case "search": {
                useSearchStore.setState({
                  searchResults: useSearchStore
                    .getState()
                    .searchResults.filter((id) => !fileIds.includes(id)),
                });
                await get().actions.updatePageContents(
                  SEARCH_PAGE_KEY,
                  "search",
                );
                break;
              }
              case "hydrus": {
                // Can't be done yet
                break;
              }
              case "virtual": {
                set((state) => {
                  const setState: Partial<PageState> = {
                    virtualPages: { ...state.virtualPages },
                  };
                  const page = setState.virtualPages?.[pageKey];
                  if (!page) {
                    return {};
                  }
                  page.fileIds = page.fileIds.filter(
                    (id) => !fileIds.includes(id),
                  );
                  return setState;
                });
                await get().actions.updatePageContents(pageKey, "virtual");
                break;
              }
            }
          },

          filterFilesFromView: async (
            filter: (fileId: FileMetadata) => Promise<boolean>,
          ) => {
            const {
              activePageKey,
              isLoadingFiles,
              pageType,
              pageName,
              loadedFiles,
            } = get();
            if (!activePageKey) {
              return;
            }
            if (isLoadingFiles) {
              throw new Error("Can not filter partially loaded page.");
            }
            if (pageType === "hydrus") {
              // Can't currently filter a hydrus view, so create a new one instead.
              const fileIdsToKeep = [];
              for (const file of loadedFiles) {
                if (!file) continue;
                if (await filter(file)) {
                  fileIdsToKeep.push(file.file_id);
                }
              }
              const newPageId = `filter-${Math.random().toString(36).substring(2)}`;
              get().actions.addVirtualPage(newPageId, {
                name: `${pageName} (filtered)`,
                fileIds: fileIdsToKeep,
              });
              await get().actions.setPage(newPageId, "virtual");
            } else {
              const fileIdsToRemove = [];
              for (const file of loadedFiles) {
                if (!file) continue;
                if (!(await filter(file))) {
                  fileIdsToRemove.push(file.file_id);
                }
              }
              get().actions.removeFilesFromPage(
                activePageKey,
                pageType,
                fileIdsToRemove,
              );
            }
          },

          sortFilesFromView: async (
            comparator: (a: number, b: number) => number,
          ) => {
            const {
              activePageKey,
              pageType,
              pageName,
              fileIds,
              loadedFiles,
              isLoadingFiles,
            } = get();
            if (!activePageKey) {
              return;
            }
            if (isLoadingFiles) {
              throw new Error("Can not sort partially loaded page.");
            }
            const indices = loadedFiles.map((_file, index) => index);
            indices.sort((a, b) => comparator(a, b));
            if (pageType === "hydrus") {
              // Can't currently re-order a hydrus view, so create a new one instead.
              const newPageId = `sort-${Math.random().toString(36).substring(2)}`;
              get().actions.addVirtualPage(newPageId, {
                name: `${pageName} (sorted)`,
                fileIds: indices.map((i) => loadedFiles[i]!.file_id),
              });
              await get().actions.setPage(newPageId, "virtual");
            } else if (pageType === "search") {
              useSearchStore.setState({
                searchResults: indices.map((i) => fileIds[i]!),
              });
              get().actions.updatePageContents(SEARCH_PAGE_KEY, "search");
            } else if (pageType === "virtual") {
              set((state) => {
                const setState: Partial<PageState> = {
                  virtualPages: { ...state.virtualPages },
                };
                const page = setState.virtualPages?.[activePageKey];
                if (!page) {
                  return {};
                }
                page.fileIds = indices.map((i) => fileIds[i]!);
                return setState;
              });
              get().actions.updatePageContents(activePageKey, "virtual");
            }
          },

          setIsLoadingPaused: (isLoadingPaused: boolean) => {
            set((state) => {
              const nextPaused = state.isLoadingFiles && isLoadingPaused;
              const { activePageKey, totalFileCount } = state;
              const { eagerLoadThreshold, rememberResumedPages } =
                usePreferencesStore.getState();
              if (activePageKey === null || !rememberResumedPages) {
                return { isLoadingPaused: nextPaused };
              }
              if (isLoadingPaused) {
                return {
                  isLoadingPaused: nextPaused,
                  eagerLoadPageKeys: state.eagerLoadPageKeys.filter(
                    (key) => key !== activePageKey,
                  ),
                  ...(activePageKey === SEARCH_PAGE_KEY
                    ? { eagerLoadSearchTags: null }
                    : {}),
                };
              }
              if (
                !state.isLoadingFiles ||
                !state.isLoadingPaused ||
                totalFileCount <= Math.max(0, eagerLoadThreshold) ||
                state.alwaysEagerLoadPageKeys.includes(activePageKey)
              ) {
                return { isLoadingPaused: nextPaused };
              }
              let searchTags = state.eagerLoadSearchTags;
              if (activePageKey === SEARCH_PAGE_KEY) {
                const { searchedTags } = useSearchStore.getState();
                if (searchedTags === null) {
                  return { isLoadingPaused: nextPaused };
                }
                searchTags = [...searchedTags];
              }

              const nextEagerLoadPageKeys = [
                ...state.eagerLoadPageKeys.filter(
                  (key) => key !== activePageKey,
                ),
                activePageKey,
              ].slice(-EAGER_LOAD_PAGE_LIMIT);
              return {
                isLoadingPaused: nextPaused,
                eagerLoadPageKeys: nextEagerLoadPageKeys,
                eagerLoadSearchTags: nextEagerLoadPageKeys.includes(
                  SEARCH_PAGE_KEY,
                )
                  ? searchTags
                  : null,
              };
            });
            if (!isLoadingPaused) {
              get().metadataLoadController?.wakeup();
            }
          },

          addEagerLoadPageKey: (pageKey) => {
            if (get().alwaysEagerLoadPageKeys.includes(pageKey)) return;
            set((state) => ({
              alwaysEagerLoadPageKeys: [
                ...state.alwaysEagerLoadPageKeys,
                pageKey,
              ],
            }));
          },

          removeEagerLoadPageKey: (pageKey) => {
            set((state) => ({
              alwaysEagerLoadPageKeys: state.alwaysEagerLoadPageKeys.filter(
                (key) => key !== pageKey,
              ),
              eagerLoadPageKeys: state.eagerLoadPageKeys.filter(
                (key) => key !== pageKey,
              ),
              ...(pageKey === SEARCH_PAGE_KEY
                ? { eagerLoadSearchTags: null }
                : {}),
            }));
          },
        },
      };
    },
    {
      name: "hydrui-page-state",
      storage: jsonStorage,
      // Only persist specific keys
      partialize: (state) => ({
        pageName: state.pageName,
        selectedPageKeys: state.selectedPageKeys,
        virtualPages: state.virtualPages,
        virtualPageKeys: state.virtualPageKeys,
        pages: state.pages,
        activePageKey: state.activePageKey,
        pageType: state.pageType,
        alwaysEagerLoadPageKeys: state.alwaysEagerLoadPageKeys,
        eagerLoadPageKeys: state.eagerLoadPageKeys,
        eagerLoadSearchTags: state.eagerLoadSearchTags,
      }),
    },
  ),
);

useApiStore.subscribe((state, prevState) => {
  if (prevState.isAuthenticated && !state.isAuthenticated) {
    usePageStore.setState({ startupInitialized: false });
  }
});

useSearchStore.subscribe((state, prevState) => {
  if (
    state.searchStatus === "loaded" &&
    (state.searchedTags !== prevState.searchedTags ||
      prevState.searchStatus !== "loaded")
  ) {
    const { eagerLoadPageKeys, eagerLoadSearchTags } = usePageStore.getState();
    if (
      eagerLoadPageKeys.includes(SEARCH_PAGE_KEY) &&
      (state.searchedTags === null ||
        eagerLoadSearchTags === null ||
        !areStringArraysEqual(state.searchedTags, eagerLoadSearchTags))
    ) {
      usePageStore.setState({
        eagerLoadPageKeys: eagerLoadPageKeys.filter(
          (key) => key !== SEARCH_PAGE_KEY,
        ),
        eagerLoadSearchTags: null,
      });
    }
  }
  if (
    state.searchStatus === "loading" &&
    state.serial !== prevState.serial &&
    usePageStore.getState().activePageKey === SEARCH_PAGE_KEY
  ) {
    stopSupersededSearchLoad?.();
  }
  if (state.searchResults !== prevState.searchResults) {
    const updatePromise = usePageStore
      .getState()
      .actions.updatePageContents(SEARCH_PAGE_KEY, "search");
    pendingSearchUpdate = updatePromise;
    void updatePromise.finally(() => {
      if (pendingSearchUpdate === updatePromise) {
        pendingSearchUpdate = null;
      }
    });
  }
});
