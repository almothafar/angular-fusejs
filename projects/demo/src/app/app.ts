import { Component, signal, computed, inject, ChangeDetectionStrategy } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { NavigationEnd, PRIMARY_OUTLET, Router } from '@angular/router';
import { HttpClient } from '@angular/common/http';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { debounceTime, distinctUntilChanged, filter, map } from 'rxjs';
import { AngularFuseJsResult, AngularFuseJsService } from '@almothafar/angular-fusejs';
import { BUILD_INFO } from './build-info';
import { DemoRecord, DemoSource, FieldMapping, FlatField, flatten, readPath, valueAt } from './data-sources/demo-source';
import { localBooksSource } from './data-sources/local-books.source';
import { countriesSource } from './data-sources/countries.source';
import { openLibrarySource } from './data-sources/open-library.source';
import { theMealDbSource } from './data-sources/themealdb.source';
import { artInstituteSource } from './data-sources/art-institute.source';
import { SourceSwitcherComponent } from './components/source-switcher.component';
import { ViewControlsComponent } from './components/view-controls.component';
import { SearchBarComponent, Suggestion } from './components/search-bar.component';
import { CardVM, ResultCardComponent } from './components/result-card.component';
import { MappingEditorComponent } from './components/mapping-editor.component';

type DemoResult = AngularFuseJsResult<DemoRecord>;

/** How long to wait after the user stops typing before a remote source fetches. */
const REMOTE_DEBOUNCE_MS = 800;

/** Minimum characters before a remote source will fetch. */
const MIN_REMOTE_QUERY_LENGTH = 3;

/** How many type-ahead suggestions to surface (sources that opt in). */
const MAX_SUGGESTIONS = 8;

@Component({
  selector: 'app-root',
  imports: [
    DatePipe,
    FormsModule,
    SourceSwitcherComponent,
    ViewControlsComponent,
    SearchBarComponent,
    ResultCardComponent,
    MappingEditorComponent,
  ],
  templateUrl: './app.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  styleUrl: './app.scss',
})
export class App {
  private http = inject(HttpClient);
  private router = inject(Router);
  private fuseService = new AngularFuseJsService<DemoRecord>();
  /** Monotonic load counter — only the latest load may mutate state (discards stale responses). */
  private requestSeq = 0;
  /** Guards the first route sync so the default source still loads even when its id matches. */
  private initialized = false;

  protected readonly title = signal('Angular FuseJS Demo');
  protected readonly buildTime = BUILD_INFO.timestamp;

  // --- Data sources -------------------------------------------------------
  protected readonly sources: readonly DemoSource[] = [
    localBooksSource,
    countriesSource,
    openLibrarySource,
    theMealDbSource,
    artInstituteSource,
  ];
  protected readonly activeSource = signal<DemoSource>(this.sources[0]);

  /** User-supplied API key for sources that accept one (in-memory only, reset on switch). */
  protected readonly apiKey = signal('');

  /** Live mapping override from the introspection UI (null = use the source default). */
  protected readonly mappingOverride = signal<FieldMapping | null>(null);
  /** The mapping actually in effect: the introspection override, else the source default. */
  protected readonly effectiveMapping = computed<FieldMapping>(() => this.mappingOverride() ?? this.activeSource().mapping);

  protected readonly searchTerm = signal('');
  protected readonly items = signal<DemoRecord[]>([]);
  protected readonly loading = signal(false);
  protected readonly loadError = signal<string | null>(null);
  /** The query whose results are currently loaded (for remote sources). */
  protected readonly loadedQuery = signal<string | null>(null);

  // --- View controls (two-way bound into <app-view-controls>) -------------
  protected readonly density = signal<'comfortable' | 'compact'>('comfortable');
  protected readonly fontScale = signal(1);
  /** 0 means "auto" (auto-fill columns). Ignored in compact mode. */
  protected readonly columns = signal(0);

  /** Minimum characters before a remote source fetches (exposed to the template). */
  protected readonly minRemoteChars = MIN_REMOTE_QUERY_LENGTH;

  constructor() {
    // Remote sources fetch as you type: debounced, only on change, only while a remote source is active.
    toObservable(this.searchTerm)
      .pipe(
        map(term => term.trim()),
        debounceTime(REMOTE_DEBOUNCE_MS),
        distinctUntilChanged(),
        filter(() => this.activeSource().kind === 'remote'),
        takeUntilDestroyed(),
      )
      .subscribe(term => {
        if (term.length >= MIN_REMOTE_QUERY_LENGTH) {
          void this.loadFrom(term);
        } else {
          // Below the threshold: invalidate any in-flight load and reset to the prompt.
          this.requestSeq++;
          this.loading.set(false);
          this.items.set([]);
          this.loadError.set(null);
          this.loadedQuery.set(null);
        }
      });

    // The URL is the source of truth: the switcher navigates, and every navigation
    // (including the initial one and back/forward) drives the active source from here.
    this.router.events
      .pipe(
        filter((e): e is NavigationEnd => e instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe(() => this.syncSourceFromUrl());
  }

  /** The switcher only navigates; `syncSourceFromUrl` does the actual switch on NavigationEnd. */
  protected selectSource(source: DemoSource): void {
    if (source === this.activeSource()) {
      return;
    }
    void this.router.navigate(['/', source.id]);
  }

  /** Apply a user-supplied API key (in-memory only) and re-fetch if a query is active. */
  protected onApiKeyChange(value: string): void {
    this.apiKey.set(value);
    this.activeSource().apiKey?.set(value);
    const term = this.searchTerm().trim();
    if (this.activeSource().kind === 'remote' && term.length >= MIN_REMOTE_QUERY_LENGTH) {
      void this.loadFrom(term);
    }
  }

  /** Apply a live mapping change from the introspection UI (null resets to the source default). */
  protected onMappingChange(mapping: FieldMapping | null): void {
    this.mappingOverride.set(mapping);
  }

  /** Resolve the `:sourceId` segment to a source and activate it (normalizing unknown ids). */
  private syncSourceFromUrl(): void {
    const tree = this.router.parseUrl(this.router.url);
    const id = tree.root.children[PRIMARY_OUTLET]?.segments[0]?.path ?? '';
    const source = this.sources.find(s => s.id === id);
    if (!source) {
      // Empty / unknown hash → normalize to the default source (replace, don't stack history).
      void this.router.navigate(['/', this.sources[0].id], { replaceUrl: true });
      return;
    }
    this.activateSource(source);
  }

  private activateSource(source: DemoSource): void {
    // Skip redundant re-activation, but always run once so the initial source loads.
    if (source === this.activeSource() && this.initialized) {
      return;
    }
    this.initialized = true;
    this.activeSource.set(source);
    this.searchTerm.set('');
    this.loadError.set(null);
    this.loadedQuery.set(null);
    // Reset any user-supplied key (in-memory only): clear the field and the source default.
    this.apiKey.set('');
    source.apiKey?.set('');
    // Drop any field-mapping override so the new source starts from its own default.
    this.mappingOverride.set(null);
    if (source.kind === 'local') {
      void this.loadFrom(undefined);
    } else {
      // Remote: invalidate any in-flight load and wait for the user to type (no prefetch).
      this.requestSeq++;
      this.loading.set(false);
      this.items.set([]);
    }
  }

  private async loadFrom(query: string | undefined): Promise<void> {
    const source = this.activeSource();
    const seq = ++this.requestSeq;
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const data = await source.load(this.http, query);
      if (seq !== this.requestSeq) {
        return; // a newer load (or a source switch) superseded this one — discard
      }
      this.items.set(data);
    } catch {
      if (seq !== this.requestSeq) {
        return;
      }
      this.items.set([]);
      this.loadError.set('Could not load data. Check your connection and try again.');
    } finally {
      // Only the latest load settles the shared loading/searching state.
      if (seq === this.requestSeq) {
        this.loading.set(false);
        this.loadedQuery.set(query ?? null);
      }
    }
  }

  protected readonly totalCount = computed(() => this.items().length);

  /** Leaf field paths from the loaded data (sampled from the first record) for the introspection UI. */
  protected readonly sampleFields = computed<FlatField[]>(() => {
    const first = this.items()[0];
    return first ? flatten(first) : [];
  });

  /** Remote source with nothing loaded yet and not enough characters typed — prompt the user. */
  protected readonly awaitingRemoteInput = computed(
    () => this.activeSource().kind === 'remote' && this.items().length === 0 && this.searchTerm().trim().length < MIN_REMOTE_QUERY_LENGTH,
  );

  /**
   * True while a remote fetch is in flight OR a remote query (≥ min length) has been typed but
   * not yet fetched — covers the debounce window so the user gets immediate feedback.
   *
   * Scoped to remote sources on purpose: a local source loads its bundled array effectively
   * instantly, so the brief `loading` flip on a source switch would flash the "Searching…"
   * status (and jump the layout) for a few ms with no real search happening.
   */
  protected readonly searching = computed(() => {
    if (this.activeSource().kind !== 'remote') {
      return false;
    }
    if (this.loading()) {
      return true;
    }
    const term = this.searchTerm().trim();
    return term.length >= MIN_REMOTE_QUERY_LENGTH && term !== this.loadedQuery();
  });

  /** Raw Fuse results, or the whole loaded dataset when there is no search term. */
  private readonly results = computed<DemoResult[]>(() => {
    const term = this.searchTerm().trim();
    const list = this.items();
    if (!term) {
      // Show everything (the results box scrolls) — no cap, no pagination.
      return list as DemoResult[];
    }
    return this.fuseService.searchList(list, term, {
      keys: this.effectiveMapping().keys,
      supportHighlight: true,
      threshold: 0.4,
      minSearchTermLength: 2,
      includeScore: true,
      // Normalize Arabic text before matching (alef/ta-marbuta variants + tashkeel).
      getFn: (obj: DemoRecord, path: string | string[]): string => {
        // Fuse may hand us a single key or an array of segments; normalize to a
        // dotted path so nested keys like "name.common" resolve to their value.
        const dotted = (Array.isArray(path) ? path : [path]).join('.');
        const value = readPath(obj, dotted);
        const text = Array.isArray(value) ? value.join(' ') : String(value ?? '');
        return this.normalizeArabicText(text);
      },
    });
  });

  /** View models for the template, projected through the active source's mapping. */
  protected readonly cards = computed<CardVM[]>(() => {
    const source = this.activeSource();
    const mapping = this.effectiveMapping();
    const hasTerm = !!this.searchTerm().trim();
    // Image resolution: an introspection-picked path wins (its value is used as a URL);
    // otherwise the source's own resolver. Only then does a card get a cover slot.
    // '' within that means "use the placeholder".
    const imagePath = mapping.imagePath;
    const resolveImage = imagePath ? (record: DemoRecord) => valueAt(record, imagePath) : source.imageUrl;
    // detailUrl reads the raw (non-highlighted) record so the link key isn't wrapped in <em>.
    const resolveLink = source.detailUrl;
    return this.results().map((result, index) => {
      const highlighted = (result.fuseJsHighlighted ?? result) as DemoRecord;
      const score = result.fuseJsScore;
      const lang = result['language'];
      const plainTitle = valueAt(result, mapping.titlePath);
      return {
        id: `${index}:${plainTitle}`,
        title: valueAt(highlighted, mapping.titlePath),
        plainTitle,
        subtitle: mapping.subtitlePath ? valueAt(highlighted, mapping.subtitlePath) : '',
        meta: mapping.metaPath ? valueAt(highlighted, mapping.metaPath) : '',
        matchPercent: hasTerm && score !== undefined ? Math.round((1 - score) * 100) : null,
        lang: typeof lang === 'string' ? lang : null,
        imageUrl: resolveImage ? (resolveImage(result) ?? '') : null,
        imageStyle: source.imageStyle ?? 'poster',
        detailUrl: resolveLink ? (resolveLink(result) ?? null) : null,
      };
    });
  });

  /**
   * Top matches for the type-ahead dropdown, for sources that opt in (`suggestions`).
   * Reuses the already-ranked `results()`; choosing one sets the term to that title.
   */
  protected readonly suggestions = computed<Suggestion[]>(() => {
    const source = this.activeSource();
    if (!source.suggestions || !this.searchTerm().trim()) {
      return [];
    }
    const titlePath = this.effectiveMapping().titlePath;
    const resolveImage = source.imageUrl;
    return this.results()
      .slice(0, MAX_SUGGESTIONS)
      .map(result => {
        const highlighted = (result.fuseJsHighlighted ?? result) as DemoRecord;
        return {
          label: valueAt(highlighted, titlePath),
          value: valueAt(result, titlePath),
          imageUrl: resolveImage ? (resolveImage(result) ?? null) : null,
        };
      });
  });

  /**
   * Normalizes Arabic text for better fuzzy search matching
   * - Converts alef variations (أ, إ, آ) to plain alef (ا)
   * - Converts ta marbuta (ة) to ha (ه)
   * - Removes Arabic diacritics (tashkeel)
   */
  private normalizeArabicText(text: string): string {
    return text.replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/[ً-ٟ]/g, '');
  }
}
