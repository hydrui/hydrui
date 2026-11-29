import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SortFilesBy } from "@/constants/sort";

import { client } from "./apiStore";
import { SEARCH_PAGE_KEY, usePageStore } from "./pageStore";
import { usePreferencesStore } from "./preferencesStore";
import { useSearchStore } from "./searchStore";

const FILE_COUNT = 700;
const THRESHOLD = 300;

function metadataResponse(fileIds: number[]) {
  return {
    version: 1,
    hydrus_version: 1,
    metadata: fileIds.map((fileId) => ({
      file_id: fileId,
      hash: `hash-${fileId}`,
    })),
  };
}

function pageInfoResponse(pageKey: string, fileIds: number[]) {
  return {
    version: 1,
    hydrus_version: 1,
    page_info: {
      name: "Inbox",
      page_key: pageKey,
      page_state: 0,
      page_type: 0,
      is_media_page: true,
      media: { num_files: fileIds.length, hash_ids: fileIds },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function startSearchLoad() {
  usePageStore.setState({ activePageKey: SEARCH_PAGE_KEY, pageType: "search" });
  return usePageStore
    .getState()
    .actions.updatePageContents(SEARCH_PAGE_KEY, "search");
}

function expectDenseState() {
  const state = usePageStore.getState();
  expect(Array.from(state.loadedFiles).every(Boolean)).toBe(true);
  expect(state.loadedFiles).toHaveLength(state.loadedFileCount);
  expect(state.fileIds).toHaveLength(state.loadedFileCount);
  expect(state.totalFileCount).toBe(state.loadedFileCount);
}

describe("pageStore metadata loading and refresh", () => {
  beforeEach(() => {
    usePageStore.setState({
      fileIds: [],
      fileIdToIndex: new Map(),
      loadedFiles: [],
      loadedFileCount: 0,
      totalFileCount: 0,
      isLoadingFiles: false,
      isLoadingPaused: false,
      isLoadingAwake: false,
      lastRequestId: 0,
      currentAbortController: null,
      metadataLoadController: null,
      error: null,
      activePageKey: null,
      pageType: "search",
      virtualPages: {},
      virtualPageKeys: [],
      alwaysEagerLoadPageKeys: [],
      eagerLoadPageKeys: [],
      eagerLoadSearchTags: null,
    });
    usePreferencesStore.setState({
      eagerLoadThreshold: THRESHOLD,
      eagerLoadUpToThreshold: true,
      rememberResumedPages: false,
    });
    useSearchStore.setState({
      searchTags: ["inbox"],
      searchedTags: ["inbox"],
      searchSort: SortFilesBy.IMPORT_TIME,
      searchAscending: false,
      searchResults: Array.from({ length: FILE_COUNT }, (_, i) => i + 1),
      searchStatus: "loaded",
      searchError: null,
      autoSearch: false,
      cancelSearch: null,
      serial: 0,
    });
    vi.spyOn(client, "getFileMetadata").mockImplementation(async (fileIds) =>
      metadataResponse(fileIds),
    );
    vi.spyOn(client, "getPages").mockResolvedValue({
      version: 1,
      hydrus_version: 1,
      pages: { name: "Root", page_key: "root", pages: [] },
    });
  });

  afterEach(() => {
    usePageStore.getState().actions.cancelCurrentPageLoad();
    vi.restoreAllMocks();
  });

  it("refreshes search pages by rerunning active queries, condensing paused loads, and preserving manual files when tags are empty", async () => {
    const initialLoad = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    await usePageStore
      .getState()
      .metadataLoadController!.demandFetchMetadata([FILE_COUNT]);
    expect(usePageStore.getState().loadedFiles[THRESHOLD]).toBeUndefined();

    const searchDeferred = deferred<{
      version: number;
      hydrus_version: number;
      file_ids: number[];
    }>();
    const searchFiles = vi
      .spyOn(client, "searchFiles")
      .mockReturnValue(searchDeferred.promise);

    const refreshPromise = usePageStore
      .getState()
      .actions.refreshPage(SEARCH_PAGE_KEY, "search");
    await initialLoad;

    const mid = usePageStore.getState();
    expect(mid.isLoadingPaused).toBe(false);
    expect(mid.isLoadingFiles).toBe(false);
    expect(mid.metadataLoadController).toBeNull();
    expectDenseState();

    searchDeferred.resolve({
      version: 1,
      hydrus_version: 1,
      file_ids: [9, 10],
    });
    await refreshPromise;
    expect(searchFiles).toHaveBeenCalledTimes(1);
    expect(usePageStore.getState().fileIds).toEqual([9, 10]);
    expect(usePageStore.getState().loadedFileCount).toBe(2);
    expect(usePageStore.getState().isLoadingFiles).toBe(false);

    // No active query (searchedTags === null) preserves manually added files even if searchTags has unsubmitted input.
    searchFiles.mockClear();
    usePageStore.setState({ activePageKey: null, fileIds: [] });
    useSearchStore.setState({
      searchTags: ["unsubmitted"],
      searchedTags: null,
      searchResults: [42, 43],
    });
    usePageStore.setState({
      activePageKey: SEARCH_PAGE_KEY,
      pageType: "search",
    });
    await usePageStore
      .getState()
      .actions.refreshPage(SEARCH_PAGE_KEY, "search");
    expect(searchFiles).not.toHaveBeenCalled();
    expect(usePageStore.getState().fileIds).toEqual([42, 43]);
  });

  it("condenses paused Hydrus pages and shows loading state across updatePageContents and refreshPage", async () => {
    const allIds = Array.from({ length: FILE_COUNT }, (_, i) => i + 1);
    const updateInfoDeferred = deferred<ReturnType<typeof pageInfoResponse>>();
    const getPageInfo = vi
      .spyOn(client, "getPageInfo")
      .mockResolvedValueOnce(pageInfoResponse("page-1", allIds))
      .mockReturnValueOnce(updateInfoDeferred.promise)
      .mockResolvedValue(pageInfoResponse("page-1", [1, 2]));
    const refreshDeferred = deferred<void>();
    const refreshPage = vi
      .spyOn(client, "refreshPage")
      .mockReturnValue(refreshDeferred.promise);

    usePageStore.setState({ activePageKey: "page-1", pageType: "hydrus" });
    const initialLoad = usePageStore
      .getState()
      .actions.updatePageContents("page-1", "hydrus");
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    await usePageStore
      .getState()
      .metadataLoadController!.demandFetchMetadata([FILE_COUNT]);
    usePageStore.getState().actions.setSelectedFiles("page-1", [1, FILE_COUNT]);

    // Direct updatePageContents condenses sparse slots and marks loading/awake while getPageInfo is pending.
    const directUpdate = usePageStore
      .getState()
      .actions.updatePageContents("page-1", "hydrus");
    await initialLoad;
    expect(usePageStore.getState().isLoadingFiles).toBe(true);
    expect(usePageStore.getState().isLoadingPaused).toBe(false);
    expect(usePageStore.getState().isLoadingAwake).toBe(true);
    expect(usePageStore.getState().loadedFileCount).toBeGreaterThan(THRESHOLD);
    expectDenseState();

    updateInfoDeferred.resolve(pageInfoResponse("page-1", allIds));
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    await usePageStore
      .getState()
      .metadataLoadController!.demandFetchMetadata([FILE_COUNT]);

    const refreshPromise = usePageStore
      .getState()
      .actions.refreshPage("page-1", "hydrus");
    await directUpdate;
    expect(usePageStore.getState().isLoadingPaused).toBe(false);
    expect(usePageStore.getState().isLoadingAwake).toBe(true);
    expect(usePageStore.getState().loadedFileCount).toBeGreaterThan(THRESHOLD);
    expect(usePageStore.getState().selectedFilesByPage["page-1"]).toEqual([
      1,
      FILE_COUNT,
    ]);
    expectDenseState();

    refreshDeferred.resolve();
    await refreshPromise;
    expect(refreshPage).toHaveBeenCalledWith("page-1");
    expect(getPageInfo).toHaveBeenCalledTimes(4);
    expect(usePageStore.getState().fileIds).toEqual([1, 2]);
    expect(usePageStore.getState().isLoadingFiles).toBe(false);
  });

  it("loads oversized pages on demand unless preloading or a saved page applies", async () => {
    usePreferencesStore.setState({ eagerLoadUpToThreshold: false });

    const onDemandLoad = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    expect(client.getFileMetadata).not.toHaveBeenCalled();

    const { actions } = usePageStore.getState();
    actions.setIsLoadingPaused(false);
    await onDemandLoad;
    expect(usePageStore.getState().loadedFileCount).toBe(FILE_COUNT);
    expect(usePageStore.getState().eagerLoadPageKeys).toEqual([]);

    actions.addEagerLoadPageKey(SEARCH_PAGE_KEY);
    usePreferencesStore.setState({ rememberResumedPages: true });
    const savedLoad = startSearchLoad();
    expect(usePageStore.getState().isLoadingPaused).toBe(false);
    actions.setIsLoadingPaused(true);
    expect(usePageStore.getState().alwaysEagerLoadPageKeys).toEqual([
      SEARCH_PAGE_KEY,
    ]);
    actions.setIsLoadingPaused(false);
    await savedLoad;
    expect(usePageStore.getState().loadedFileCount).toBe(FILE_COUNT);

    actions.removeEagerLoadPageKey(SEARCH_PAGE_KEY);
    const loadAfterRemoval = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    expect(usePageStore.getState().loadedFileCount).toBe(0);
    actions.cancelCurrentPageLoad();
    await loadAfterRemoval;

    usePreferencesStore.setState({ eagerLoadThreshold: FILE_COUNT });
    await startSearchLoad();
    expect(usePageStore.getState().loadedFileCount).toBe(FILE_COUNT);
  });

  it("pauses at non-chunk-aligned and zero thresholds while serving demandFetchMetadata", async () => {
    const loadPromise = startSearchLoad();
    await vi.waitFor(() => {
      expect(usePageStore.getState().isLoadingPaused).toBe(true);
      expect(usePageStore.getState().isLoadingAwake).toBe(false);
    });
    expect(usePageStore.getState().loadedFileCount).toBe(THRESHOLD);
    usePageStore.getState().actions.cancelCurrentPageLoad();
    await loadPromise;

    vi.mocked(client.getFileMetadata).mockClear();
    usePreferencesStore.setState({ eagerLoadThreshold: 0 });
    const zeroLoad = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    expect(usePageStore.getState().loadedFileCount).toBe(0);
    expect(client.getFileMetadata).not.toHaveBeenCalled();

    const [demanded] = await usePageStore
      .getState()
      .metadataLoadController!.demandFetchMetadata([1]);
    expect(demanded?.file_id).toBe(1);
    expect(usePageStore.getState().isLoadingPaused).toBe(true);
    usePageStore.getState().actions.cancelCurrentPageLoad();
    await zeroLoad;
  });

  it("resolves demandFetchMetadata accurately after mid-load edits and omitted-ID compaction", async () => {
    const pausedLoad = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );

    usePageStore.getState().actions.updateFileNotes(1, { note: "edited" }, []);
    const [edited, onDemand] = await usePageStore
      .getState()
      .metadataLoadController!.demandFetchMetadata([1, THRESHOLD + 1]);
    expect(edited?.notes).toEqual({ note: "edited" });
    expect(onDemand?.file_id).toBe(THRESHOLD + 1);
    expect(usePageStore.getState().loadedFiles[THRESHOLD]?.file_id).toBe(
      THRESHOLD + 1,
    );
    usePageStore.getState().actions.cancelCurrentPageLoad();
    await pausedLoad;

    // Final-chunk omitted ID triggers condenseLoadedFiles before waitForChunks wakes.
    usePageStore.setState({ activePageKey: null });
    usePreferencesStore.setState({ eagerLoadThreshold: 0 });
    useSearchStore.setState({ searchResults: [1, 2, 3] });
    vi.spyOn(client, "getFileMetadata").mockResolvedValueOnce(
      metadataResponse([2, 3]),
    );
    const shortLoad = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );

    const controller = usePageStore.getState().metadataLoadController!;
    const missingDemand = controller.demandFetchMetadata([1]);
    const [file2] = await controller.demandFetchMetadata([2]);
    await expect(missingDemand).rejects.toThrow("unexpectedly unrealized: 1");
    await shortLoad;
    expect(file2?.file_id).toBe(2);
    expect(usePageStore.getState().fileIds).toEqual([2, 3]);
    expect(usePageStore.getState().isLoadingPaused).toBe(false);
  });

  it("binds search exemptions to displayed results, snapshots pause eligibility, and prunes keys on pause, delete, and cap", async () => {
    usePreferencesStore.setState({ rememberResumedPages: true });
    const loadPromise = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    // With autoSearch off, editing searchTags before resuming still binds the exemption to displayed results ("inbox").
    useSearchStore.getState().actions.setSearchTags(["rating:safe"]);
    usePageStore.getState().actions.setIsLoadingPaused(false);
    await loadPromise;
    expect(usePageStore.getState().loadedFileCount).toBe(FILE_COUNT);
    expect(usePageStore.getState().eagerLoadPageKeys).toEqual([
      SEARCH_PAGE_KEY,
    ]);
    expect(usePageStore.getState().eagerLoadSearchTags).toEqual(["inbox"]);

    // Reloading "inbox" stays remembered even if searchTags or remembered keys change mid-load.
    let resolveChunk1!: (value: ReturnType<typeof metadataResponse>) => void;
    vi.spyOn(client, "getFileMetadata").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveChunk1 = resolve;
        }),
    );
    const rememberedLoad = startSearchLoad();
    useSearchStore.getState().actions.setSearchTags(["another:tag"]);
    expect(usePageStore.getState().eagerLoadPageKeys).toEqual([
      SEARCH_PAGE_KEY,
    ]);
    usePageStore.getState().actions.removeEagerLoadPageKey(SEARCH_PAGE_KEY);
    expect(usePageStore.getState().eagerLoadPageKeys).toEqual([]);
    expect(usePageStore.getState().eagerLoadSearchTags).toBeNull();
    resolveChunk1(
      metadataResponse(Array.from({ length: 256 }, (_, i) => i + 1)),
    );
    await rememberedLoad;
    expect(usePageStore.getState().loadedFileCount).toBe(FILE_COUNT);

    // Running the new query ("another:tag") prunes the old "inbox" exemption and pauses at threshold.
    usePageStore.setState({
      eagerLoadPageKeys: [SEARCH_PAGE_KEY],
      eagerLoadSearchTags: ["inbox"],
    });
    vi.spyOn(client, "searchFiles").mockResolvedValueOnce({
      version: 1,
      hydrus_version: 1,
      file_ids: Array.from({ length: FILE_COUNT }, (_, i) => i + 1),
    });
    await useSearchStore.getState().actions.performSearch();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    expect(usePageStore.getState().eagerLoadPageKeys).toEqual([]);
    expect(usePageStore.getState().eagerLoadSearchTags).toBeNull();

    // Resuming and re-pausing search updates eagerLoadSearchTags, and 50-key eviction clears it.
    usePageStore.getState().actions.setIsLoadingPaused(false);
    expect(usePageStore.getState().eagerLoadSearchTags).toEqual([
      "another:tag",
    ]);
    usePageStore.getState().actions.setIsLoadingPaused(true);
    expect(usePageStore.getState().eagerLoadSearchTags).toBeNull();
    usePageStore.getState().actions.setIsLoadingPaused(false);
    usePageStore.getState().actions.cancelCurrentPageLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingFiles).toBe(false),
    );

    for (let i = 1; i <= 55; i++) {
      usePageStore.setState({
        activePageKey: `page-${i}`,
        isLoadingFiles: true,
        isLoadingPaused: true,
        totalFileCount: THRESHOLD + 1,
      });
      usePageStore.getState().actions.setIsLoadingPaused(false);
      if (i === 49) {
        expect(usePageStore.getState().eagerLoadSearchTags).toEqual([
          "another:tag",
        ]);
      }
    }
    expect(usePageStore.getState().eagerLoadPageKeys).toHaveLength(50);
    expect(usePageStore.getState().eagerLoadPageKeys).not.toContain(
      SEARCH_PAGE_KEY,
    );
    expect(usePageStore.getState().eagerLoadSearchTags).toBeNull();

    usePageStore.getState().actions.setIsLoadingPaused(true);
    expect(usePageStore.getState().eagerLoadPageKeys).not.toContain("page-55");

    usePageStore.setState({
      virtualPages: { "page-10": { name: "Temp", fileIds: [1] } },
      virtualPageKeys: ["page-10"],
    });
    usePageStore.getState().actions.removeVirtualPage("page-10");
    expect(usePageStore.getState().eagerLoadPageKeys).not.toContain("page-10");
  });

  it("cancels, switches pages, and handles fetch errors cleanly from a paused state", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    // 1. Cancel rejects pending demandFetchMetadata and stops fetching.
    const load1 = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    const slowFetch = deferred<ReturnType<typeof metadataResponse>>();
    vi.spyOn(client, "getFileMetadata").mockReturnValueOnce(slowFetch.promise);
    const demand1 = usePageStore
      .getState()
      .metadataLoadController!.demandFetchMetadata([THRESHOLD + 1]);
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingAwake).toBe(true),
    );
    usePageStore.getState().actions.cancelCurrentPageLoad();
    slowFetch.reject(
      Object.assign(new Error("Aborted"), { name: "AbortError" }),
    );
    await expect(demand1).rejects.toThrow("Aborted");
    await load1;
    expect(usePageStore.getState().isLoadingFiles).toBe(false);
    expect(usePageStore.getState().isLoadingAwake).toBe(false);

    // 2. Fetch failure after sparse out-of-order load condenses loadedFiles and clears controller.
    const load2 = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    await usePageStore
      .getState()
      .metadataLoadController!.demandFetchMetadata([FILE_COUNT]);
    vi.spyOn(client, "getFileMetadata").mockRejectedValueOnce(
      new Error("Network failure"),
    );
    await expect(
      usePageStore
        .getState()
        .metadataLoadController!.demandFetchMetadata([THRESHOLD + 1]),
    ).rejects.toThrow("Network failure");
    await load2;
    expect(usePageStore.getState().error).toBe("Failed to load file data");
    expect(usePageStore.getState().isLoadingPaused).toBe(false);
    expect(usePageStore.getState().metadataLoadController).toBeNull();
    expectDenseState();

    // 3. Switching to a failing Hydrus page wakes paused load and clears dead controllers.
    const load3 = startSearchLoad();
    await vi.waitFor(() =>
      expect(usePageStore.getState().isLoadingPaused).toBe(true),
    );
    vi.spyOn(client, "getPageInfo").mockRejectedValueOnce(
      new Error("Hydrus unavailable"),
    );
    await usePageStore.getState().actions.setPage("hydrus-2", "hydrus");
    await load3;
    expect(usePageStore.getState().error).toBe("Failed to load page data");
    expect(usePageStore.getState().isLoadingFiles).toBe(false);
    expect(usePageStore.getState().isLoadingPaused).toBe(false);
    expect(usePageStore.getState().isLoadingAwake).toBe(false);
    expect(usePageStore.getState().metadataLoadController).toBeNull();

    consoleError.mockRestore();
  });
});
