/**
 * @license
 * Sparse function-table support for the optional lazy_function_table Web build.
 * The loader below is Emscripten 6.0.12 libdylink.js (MIT), with explicit
 * metadata-preparation and postInstantiation hooks. The build checks the pinned
 * upstream sources.
 * Copyright 2020 The Emscripten Authors
 * Copyright (c) 2026 Godot Engine contributors
 * SPDX-License-Identifier: MIT
 */

#if MEMORY64 || SPLIT_MODULE || WASM2JS
#error "lazy_function_table requires wasm32 without SPLIT_MODULE or WASM2JS"
#endif

// Keep the original dynCall implementation, including i64 legalization/JSPI,
// but make its legacy path fill the target before entering a wasm trampoline.
const BreakaLazyOriginalDynCall = LibraryManager.library.$dynCall;
const BreakaLazyOriginalDynCallDeps = LibraryManager.library.$dynCall__deps || [];
#if PTHREADS
const BreakaLazyOriginalRegisterTLSInit = LibraryManager.library.$registerTLSInit;
const BreakaLazyOriginalRegisterTLSInitDeps = LibraryManager.library.$registerTLSInit__deps || [];
#endif

addToLibrary({
  $BreakaLazyTable__deps: ['$wasmTable', '$UTF8ArrayToString', '$functionsInTableMap',
#if !PTHREADS
    '$addOnInit',
#endif
  ],
  $BreakaLazyTable__postset: `
    BreakaLazyTable.canonical = new WeakMap();
    BreakaLazyTable.observed = new WeakMap();
    BreakaLazyTable.bootstrapFilled = new Set();
    BreakaLazyTable.prepared = new Map();
    Module['breakaLazyTableStats'] = () => BreakaLazyTable.stats();
#if !PTHREADS
    addOnInit(() => BreakaLazyTable.activateBitmap());
#endif
  `,
  $BreakaLazyTable: {
    // v1 uses inline guards; v2 calls the compiled ensure helper through a
    // shared compiler-generated bootstrap wrapper. Their address schema agrees.
    legacyMetadataVersion: 1,
    compilerMetadataVersion: 2,
    ranges: [],
    canonical: null,
    observed: null,
    bitmap: 0,
    activating: false,
    bootstrapFilled: null,
    prepared: null,

    rangeFor: function (index) {
      for (const range of BreakaLazyTable.ranges) {
        if (index === range.fillSlot || (index >= range.base && index < range.base + range.count)) {
          return range;
        }
      }
      return null;
    },

    metadataFor: function (binary) {
      let sections;
      if (binary instanceof WebAssembly.Module) {
        sections = WebAssembly.Module.customSections(binary, 'breaka.lazy-table');
      } else {
        if (!binary || binary.length < 8 || binary[0] !== 0 || binary[1] !== 97 || binary[2] !== 115 ||
            binary[3] !== 109 || binary[4] !== 1 || binary[5] !== 0 || binary[6] !== 0 || binary[7] !== 0) {
          throw new Error('invalid wasm header in lazy-table loader');
        }
        sections = [];
        let offset = 8;
        const leb = () => {
          let value = 0;
          let shift = 0;
          let byte;
          do {
            if (offset >= binary.length || shift >= 35) {
              throw new Error('invalid wasm section length in lazy-table loader');
            }
            byte = binary[offset++];
            if (shift === 28 && (byte & 240)) {
              throw new Error('overflowing wasm section length in lazy-table loader');
            }
            value += (byte & 127) * 2 ** shift;
            shift += 7;
          } while (byte & 128);
          return value;
        };
        while (offset < binary.length) {
          const kind = binary[offset++];
          const size = leb();
          const end = offset + size;
          if (end > binary.length) {
            throw new Error('truncated wasm section in lazy-table loader');
          }
          if (kind === 0) {
            const length = leb();
            if (offset + length > end) {
              throw new Error('truncated wasm custom section name in lazy-table loader');
            }
            const name = UTF8ArrayToString(binary, offset, length);
            offset += length;
            if (name === 'breaka.lazy-table') {
              sections.push(binary.subarray(offset, end));
            }
          }
          offset = end;
        }
      }
      if (sections.length === 0) {
        return null;
      }
      if (sections.length !== 1) {
        throw new Error('duplicate breaka.lazy-table metadata');
      }
      const bytes = new Uint8Array(sections[0]);
      return JSON.parse(UTF8ArrayToString(bytes, 0, bytes.length));
    },

    prepareModule: function (binary, tableBase, tableSize) {
      const metadata = BreakaLazyTable.metadataFor(binary);
      if (!metadata) {
        return null; // Phase two deliberately permits eager extension modules.
      }
      if ((metadata['version'] !== BreakaLazyTable.legacyMetadataVersion &&
          metadata['version'] !== BreakaLazyTable.compilerMetadataVersion) ||
          metadata['role'] !== 'side' || metadata['bitmapBits'] !== 131072 ||
          !Number.isInteger(metadata['count']) || metadata['count'] < 0 ||
          !Number.isInteger(tableBase) || tableBase <= 0 || metadata['fillSlot'] !== metadata['count'] ||
          metadata['count'] + 1 !== tableSize || tableBase + tableSize > metadata['bitmapBits']) {
        throw new Error('invalid breaka.lazy-table side-module metadata or table range');
      }
      const pairs = metadata['aliases'];
      if (!Array.isArray(pairs) || pairs.length % 2 !== 0) {
        throw new Error('invalid breaka.lazy-table alias metadata');
      }
      let previous = -1;
      const sources = new Set();
      for (let position = 0; position < pairs.length; position += 2) {
        const source = pairs[position];
        const target = pairs[position + 1];
        if (!Number.isInteger(source) || !Number.isInteger(target) || source <= previous ||
            source < 0 || target <= source || target >= metadata['count']) {
          throw new Error('invalid breaka.lazy-table canonical alias position');
        }
        sources.add(source);
        previous = source;
      }
      for (let position = 1; position < pairs.length; position += 2) {
        if (sources.has(pairs[position])) {
          throw new Error('breaka.lazy-table alias target is not its last occurrence');
        }
      }
      const fillSlot = tableBase + metadata['count'];
      if (BreakaLazyTable.prepared.has(fillSlot)) {
        throw new Error('duplicate pending breaka.lazy-table range');
      }
      BreakaLazyTable.prepared.set(fillSlot, {
        base: tableBase, count: metadata['count'], aliases: new Uint32Array(pairs),
      });
      // Keep the compact typed lookup, not the larger parsed JSON number array.
      metadata['aliases'] = null;
      return metadata;
    },

    canonicalIndex: function (range, index) {
      const pairs = range.aliases;
      const position = index - range.base;
      let left = 0;
      let right = pairs.length / 2;
      while (left < right) {
        const middle = (left + right) >>> 1;
        const source = pairs[middle * 2];
        if (source === position) {
          return range.base + pairs[middle * 2 + 1];
        }
        if (source < position) {
          left = middle + 1;
        } else {
          right = middle;
        }
      }
      return index;
    },

    register: function (base, count, fillSlot) {
      if (!Number.isInteger(base) || base < 0 || !Number.isInteger(count) || count < 0 ||
          !Number.isInteger(fillSlot) || fillSlot <= 0 || base + count > 131072 || fillSlot >= 131072 ||
          (count && fillSlot !== base + count)) {
        throw new Error('invalid breaka lazy-table registration');
      }
      for (const range of BreakaLazyTable.ranges) {
        if (range.fillSlot === fillSlot || (count && range.count && base < range.base + range.count && range.base < base + count) ||
            (range.fillSlot >= base && range.fillSlot < base + count) || (fillSlot >= range.base && fillSlot < range.base + range.count)) {
          throw new Error('overlapping breaka lazy-table registrations');
        }
      }
      // This runs from module start, before the worker has a stack or TLS.
      // Record numbers only: no allocation in C and no access to main exports.
      const prepared = BreakaLazyTable.prepared.get(fillSlot);
      if (count && (!prepared || prepared.base !== base || prepared.count !== count)) {
        throw new Error('breaka.lazy-table range registered without matching prepared metadata');
      }
      BreakaLazyTable.ranges.push({ base: base, count: count, fillSlot: fillSlot, filled: 0,
        aliases: prepared ? prepared.aliases : new Uint32Array(0) });
      BreakaLazyTable.prepared.delete(fillSlot);
      return BreakaLazyTable.bitmap;
    },

    thunk: function (range, index, bitmap) {
      // Exactly one eagerly initialized slot per module. It is safe to read
      // this slot without filling; every other callable table read uses the helper.
      const thunk = wasmTable.get(range.fillSlot);
      if (!thunk) {
        throw new Error('missing breaka lazy-table fill thunk');
      }
      thunk(index, bitmap);
    },

    markFilled: function (index) {
      if (BreakaLazyTable.bitmap) {
        HEAPU8[BreakaLazyTable.bitmap + (index >>> 3)] |= 1 << (index & 7);
      } else {
        BreakaLazyTable.bootstrapFilled.add(index);
      }
    },

    activateBitmap: function () {
      if (BreakaLazyTable.bitmap || BreakaLazyTable.activating) {
        return;
      }
      // Called only after main TLS initialization returns. calloc can itself
      // make guarded indirect calls; those continue through the bootstrap path.
      BreakaLazyTable.activating = true;
      const bitmap = wasmExports['__breaka_lazy_allocate_bitmap']();
      if (!bitmap || wasmExports['__breaka_lazy_bitmap_bits']() !== 131072) {
        abort('Unable to allocate breaka lazy-table bitmap');
      }
      BreakaLazyTable.bitmap = bitmap;
      for (const index of BreakaLazyTable.bootstrapFilled) {
        BreakaLazyTable.markFilled(index);
      }
      BreakaLazyTable.bootstrapFilled.clear();
      for (const range of BreakaLazyTable.ranges) {
        BreakaLazyTable.thunk(range, -1, bitmap);
      }
      BreakaLazyTable.activating = false;
    },

    registerModule: function (exports, tableBase, metadata) {
      if (!metadata) {
        return;
      }
      const range = BreakaLazyTable.ranges.find((entry) => entry.base === tableBase &&
        entry.count === metadata['count'] && entry.fillSlot === tableBase + metadata['count']);
      if (!range) {
        throw new Error('breaka.lazy-table module did not register its range at start');
      }
      const positions = metadata['exports'];
      if (!positions || typeof positions !== 'object' || Array.isArray(positions)) {
        throw new Error('invalid breaka.lazy-table export address metadata');
      }
      for (const name of Object.keys(positions)) {
        const position = positions[name];
        const func = exports[name];
        if (!Number.isInteger(position) || position < 0 || position >= range.count || typeof func !== 'function') {
          throw new Error('invalid breaka.lazy-table export address: ' + name);
        }
        const index = tableBase + position;
        if (BreakaLazyTable.canonicalIndex(range, index) !== index) {
          throw new Error('breaka.lazy-table export address is not its last alias: ' + name);
        }
        const existing = BreakaLazyTable.canonical.get(func);
        if (existing !== undefined && existing !== index) {
          throw new Error('conflicting breaka.lazy-table canonical function address: ' + name);
        }
        BreakaLazyTable.canonical.set(func, index);
        if (functionsInTableMap) {
          functionsInTableMap.set(func, index);
        }
      }
    },

    remember: function (func, index) {
      const range = BreakaLazyTable.rangeFor(index);
      if (func && range && !BreakaLazyTable.canonical.has(func)) {
        index = BreakaLazyTable.canonicalIndex(range, index);
        // getWasmTableEntry can run before the first addFunction initializes
        // Emscripten's map. Preserve that observed address across initialization.
        BreakaLazyTable.observed.set(func, index);
        if (functionsInTableMap) {
          functionsInTableMap.set(func, index);
        }
      }
      return func;
    },

    fill: function (index) {
      if (index <= 0 || index >= 131072 || !Number.isInteger(index)) {
        return null;
      }
      const range = BreakaLazyTable.rangeFor(index);
      const alreadyFilled = BreakaLazyTable.bitmap ?
        (HEAPU8[BreakaLazyTable.bitmap + (index >>> 3)] & (1 << (index & 7))) :
        BreakaLazyTable.bootstrapFilled.has(index);
      if (!alreadyFilled) {
        // A failed eager lookup must not poison a future side-module range.
        // The linker can grow the table before an async instance registers, so
        // both an out-of-bounds index and an in-bounds null entry stay unmarked.
        if (!range && (index >= wasmTable.length || !wasmTable.get(index))) {
          return null;
        }
        if (range && index !== range.fillSlot) {
          BreakaLazyTable.thunk(range, index, 0);
          range.filled++;
        }
        // Also mark eager entries after their first call. Growing the table only
        // appends eager callbacks, so there is no table enumeration here.
        BreakaLazyTable.markFilled(index);
      }
      return range;
    },

    stats: function () {
      return { 'bitmap': BreakaLazyTable.bitmap, 'ranges': BreakaLazyTable.ranges.map((range) => ({
        'base': range.base, 'count': range.count, 'fillSlot': range.fillSlot, 'filled': range.filled,
      })) };
    },
  },

  __breaka_lazy_register__deps: ['$BreakaLazyTable'],
  __breaka_lazy_register__sig: 'iiii',
  __breaka_lazy_register: (base, count, fillSlot) => BreakaLazyTable.register(base, count, fillSlot),
  __breaka_lazy_fill__deps: ['$BreakaLazyTable'],
  __breaka_lazy_fill__sig: 'vi',
  __breaka_lazy_fill: (index) => { BreakaLazyTable.fill(index); },

#if PTHREADS
  $breakaLazyRegisterTLSInitOriginal__deps: BreakaLazyOriginalRegisterTLSInitDeps,
  $breakaLazyRegisterTLSInitOriginal: BreakaLazyOriginalRegisterTLSInit,
  $registerTLSInit__deps: ['$breakaLazyRegisterTLSInitOriginal', '$BreakaLazyTable', '$PThread'],
  $registerTLSInit: (tlsInitFunc, moduleExports, metadata) => {
    const isMain = typeof moduleExports['__breaka_lazy_allocate_bitmap'] === 'function';
    const position = PThread.tlsInitFunctions.length;
    breakaLazyRegisterTLSInitOriginal(tlsInitFunc, moduleExports, metadata);
    if (isMain) {
      const original = PThread.tlsInitFunctions[position];
      if (PThread.tlsInitFunctions.length !== position + 1 || typeof original !== 'function') {
        abort('Unexpected Emscripten registerTLSInit callback contract');
      }
      // Preserve all upstream TLS export relocation before calloc can run.
      PThread.tlsInitFunctions[position] = () => {
        original();
        BreakaLazyTable.activateBitmap();
      };
      if (runtimeInitialized) {
        // Upstream already ran the original callback immediately in this case.
        BreakaLazyTable.activateBitmap();
      }
    }
  },
#endif

  $updateTableMap__deps: ['$BreakaLazyTable', '$functionsInTableMap', '$wasmTable'],
  $updateTableMap: (offset, count) => {
    if (!functionsInTableMap) {
      return;
    }
    for (let index = offset; index < offset + count; index++) {
      // This is an intentionally NONFILLING enumeration. Lazy exported functions
      // already have their canonical addresses from registerModule.
      if (BreakaLazyTable.rangeFor(index)) {
        continue;
      }
      const item = wasmTable.get(index);
      if (item && !BreakaLazyTable.canonical.has(item)) {
        functionsInTableMap.set(item, index);
      }
    }
  },

  $getFunctionAddress__deps: ['$BreakaLazyTable', '$updateTableMap', '$functionsInTableMap', '$wasmTable'],
  $getFunctionAddress: (func) => {
    const canonical = BreakaLazyTable.canonical.get(func);
    if (canonical !== undefined) {
      return canonical;
    }
    const observed = BreakaLazyTable.observed.get(func);
    if (observed !== undefined) {
      return observed;
    }
    if (!functionsInTableMap) {
      functionsInTableMap = new WeakMap();
      updateTableMap(0, wasmTable.length);
    }
    return functionsInTableMap.get(func) || 0;
  },

  $getEmptyTableSlot__deps: ['$BreakaLazyTable', '$freeTableIndexes', '$wasmTable'],
  $getEmptyTableSlot: () => {
    while (freeTableIndexes.length) {
      const index = freeTableIndexes.pop();
      if (!BreakaLazyTable.rangeFor(index)) {
        return index;
      }
    }
    try {
      return wasmTable.grow(1);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      abort('Unable to grow wasm table. Set ALLOW_TABLE_GROWTH.');
    }
  },

  $addFunction__docs: '/** @param {string=} sig */',
  $addFunction__deps: ['$BreakaLazyTable', '$getFunctionAddress', '$functionsInTableMap',
    '$getEmptyTableSlot', '$setWasmTableEntry', '$convertJsFunctionToWasm'],
  $addFunction: (func, sig) => {
#if ASSERTIONS
    assert(typeof func !== 'undefined');
#endif
    const existing = getFunctionAddress(func);
    if (existing) {
      return existing;
    }
    const index = getEmptyTableSlot();
    try {
      setWasmTableEntry(index, func);
    } catch (error) {
      if (!(error instanceof TypeError)) {
        throw error;
      }
#if ASSERTIONS
      assert(typeof sig !== 'undefined', 'Missing signature argument to addFunction: ' + func);
#endif
      setWasmTableEntry(index, convertJsFunctionToWasm(func, sig));
    }
    functionsInTableMap.set(func, index);
    return index;
  },

  $removeFunction__deps: ['$BreakaLazyTable', '$functionsInTableMap', '$freeTableIndexes',
    '$getWasmTableEntry', '$setWasmTableEntry'],
  $removeFunction: (index) => {
    // A segment's addresses, including its eager fill thunk, live as long as the
    // module. Neither user callbacks nor dlsym may recycle those reserved slots.
    if (BreakaLazyTable.rangeFor(index)) {
      return;
    }
    const func = getWasmTableEntry(index);
    if (functionsInTableMap && func) {
      functionsInTableMap.delete(func);
    }
    setWasmTableEntry(index, null);
    freeTableIndexes.push(index);
  },

  $getWasmTableEntry__deps: ['$BreakaLazyTable', '$wasmTable',
#if SHRINK_LEVEL == 0 || ASYNCIFY == 2
    '$wasmTableMirror',
#endif
  ],
  $getWasmTableEntry: (index) => {
#if SHRINK_LEVEL == 0 || ASYNCIFY == 2
    let func = wasmTableMirror[index];
    if (!func) {
#else
    let func;
    {
#endif
      const range = BreakaLazyTable.fill(index);
      func = wasmTable.get(index);
#if ASSERTIONS
      assert(!range || index >= range.base + range.count || func,
        'unfilled lazy function table entry: ' + index);
#endif
#if SHRINK_LEVEL == 0 || ASYNCIFY == 2
      wasmTableMirror[index] = func;
#if ASYNCIFY == 2
      if (Asyncify.isAsyncExport(func)) {
        wasmTableMirror[index] = func = Asyncify.makeAsyncFunction(func);
      }
#endif
#endif
    }
#if ASSERTIONS && ASYNCIFY != 2
    assert(wasmTable.get(index) === func, 'JavaScript-side Wasm function table mirror is out of date!');
#endif
    return BreakaLazyTable.remember(func, index);
  },

  $breakaLazyDynCallOriginal__deps: BreakaLazyOriginalDynCallDeps,
  $breakaLazyDynCallOriginal: BreakaLazyOriginalDynCall,
  $dynCall__deps: ['$breakaLazyDynCallOriginal', '$getWasmTableEntry'],
  $dynCall: (sig, ptr, args = [], promising = false) => {
    getWasmTableEntry(ptr);
    return breakaLazyDynCallOriginal(sig, ptr, args, promising);
  },

  $loadWebAssemblyModule__docs: `
   /**
    * @param {string=} libName
    * @param {Object=} localScope
    * @param {number=} handle
    */`,
  $loadWebAssemblyModule__deps: [
    '$loadDynamicLibrary', '$getMemory', '$updateGOT',
    '$relocateExports', '$resolveGlobalSymbol', '$GOTHandler',
    '$getDylinkMetadata', '$alignMemory',
    '$updateTableMap',
    '$wasmTable',
    '$addOnPostCtor', '$BreakaLazyTable',
  ],
  $loadWebAssemblyModule: (binary, flags, libName, localScope, handle) => {
#if DYLINK_DEBUG
    dbg('loadWebAssemblyModule:', libName, handle);
#endif
    var metadata = getDylinkMetadata(binary);

    // loadModule loads the wasm module after all its dependencies have been loaded.
    // can be called both sync/async.
    function loadModule() {
#if ASSERTIONS
      var originalTable = wasmTable;
#endif
#if PTHREADS
      // The first thread to load a given module needs to allocate the static
      // table and memory regions.  Later threads reuse the same table region
      // and can ignore the memory region (since memory is shared between
      // threads already).
      // If `handle` is specified then it is assumed that the calling thread has
      // exclusive access to it for the duration of this function.  See the
      // locking in `dynlink.c`.
      var firstLoad = !handle || !{{{ makeGetValue('handle', C_STRUCTS.dso.mem_allocated, 'i8') }}};
#if DYLINK_DEBUG
      dbg('firstLoad:', firstLoad);
#endif
      if (firstLoad) {
#endif
        // alignments are powers of 2
        var memAlign = Math.pow(2, metadata.memoryAlign);
        // prepare memory
        var memoryBase = metadata.memorySize ? alignMemory(getMemory(metadata.memorySize + memAlign), memAlign) : 0; // TODO: add to cleanups
        var tableBase = metadata.tableSize ? {{{ from64Expr('wasmTable.length') }}} : 0;
        if (handle) {
          {{{ makeSetValue('handle', C_STRUCTS.dso.mem_allocated, '1', 'i8') }}};
          {{{ makeSetValue('handle', C_STRUCTS.dso.mem_addr, 'memoryBase', '*') }}};
          {{{ makeSetValue('handle', C_STRUCTS.dso.mem_size, 'metadata.memorySize', 'i32') }}};
          {{{ makeSetValue('handle', C_STRUCTS.dso.table_addr, 'tableBase', '*') }}};
          {{{ makeSetValue('handle', C_STRUCTS.dso.table_size, 'metadata.tableSize', 'i32') }}};
        }
#if PTHREADS
      } else {
        // Read the values for tableBase and memoryBase from shared memory. The
        // thread that first loaded the DLL already set these values.
        memoryBase = {{{ makeGetValue('handle', C_STRUCTS.dso.mem_addr, '*') }}};
        tableBase = {{{ makeGetValue('handle', C_STRUCTS.dso.table_addr, '*') }}};
      }
#endif

      if (metadata.tableSize) {
#if ASSERTIONS
        assert({{{ from64Expr('wasmTable.length') }}} == tableBase, `unexpected table size while loading ${libName}: ${wasmTable.length}`);
#endif
#if DYLINK_DEBUG
        dbg(`loadModule: growing table by: ${metadata.tableSize}`);
#endif
        wasmTable.grow({{{ toIndexType('metadata.tableSize') }}});
      }
#if DYLINK_DEBUG
      dbg(`loadModule: memory[${memoryBase}:${memoryBase + metadata.memorySize}]` +
                     ` table[${tableBase}:${tableBase + metadata.tableSize}]`);
#endif

      // This is the export map that we ultimately return.  We declare it here
      // so it can be used within resolveSymbol.  We resolve symbols against
      // this local symbol map in the case where they are not present on the
      // global Module object.  We need this fallback because Modules sometime
      // need to import their own symbols
      var moduleExports;

      function resolveSymbol(sym) {
        var resolved = resolveGlobalSymbol(sym).sym;
        if (!resolved && localScope) {
          resolved = localScope[sym];
        }
        if (!resolved) {
          resolved = moduleExports[sym];
        }
#if ASSERTIONS
        assert(resolved, `undefined symbol '${sym}'. perhaps a side module was not linked in? if this global was expected to arrive from a system library, try to build the MAIN_MODULE with EMCC_FORCE_STDLIBS=1 in the environment`);
#endif
        return resolved;
      }

      // TODO kill ↓↓↓ (except "symbols local to this module", it will likely be
      // not needed if we require that if A wants symbols from B it has to link
      // to B explicitly: similarly to -Wl,--no-undefined)
      //
      // wasm dynamic libraries are pure wasm, so they cannot assist in
      // their own loading. When side module A wants to import something
      // provided by a side module B that is loaded later, we need to
      // add a layer of indirection, but worse, we can't even tell what
      // to add the indirection for, without inspecting what A's imports
      // are. To do that here, we use a JS proxy (another option would
      // be to inspect the binary directly).
      var proxyHandler = {
        get(stubs, prop) {
          // symbols that should be local to this module
          switch (prop) {
            case '__memory_base':
              return {{{ to64('memoryBase') }}};
            case '__table_base':
              return {{{ to64('tableBase') }}};
#if MEMORY64
#if MEMORY64 == 2
            case '__memory_base32':
              return memoryBase;
#endif
            case '__table_base32':
              return tableBase;
#endif
          }
          if (prop in wasmImports && !wasmImports[prop].stub) {
            // No stub needed, symbol already exists in symbol table
            var res = wasmImports[prop];
#if ASYNCIFY
            // Asyncify wraps exports, and we need to look through those wrappers.
            if (res.orig) {
              res = res.orig;
            }
#endif
            return res;
          }
          // Return a stub function that will resolve the symbol
          // when first called.
          if (!(prop in stubs)) {
            var resolved;
            stubs[prop] = (...args) => {
              resolved ||= resolveSymbol(prop);
              return resolved(...args);
            };
          }
          return stubs[prop];
        }
      };
      var proxy = new Proxy({}, proxyHandler);
      var GOTProxy = new Proxy(metadata.weakImports, GOTHandler);
      var info = {
        'GOT.mem': GOTProxy,
        'GOT.func': GOTProxy,
        'env': proxy,
        '{{{ WASI_MODULE_NAME }}}': proxy,
      };

      // Read aliases before module start can expose raw functions to JavaScript.
      // Precompiled worker modules use the same metadata path.
      var lazyMetadata = BreakaLazyTable.prepareModule(binary, tableBase, metadata.tableSize);

      function postInstantiation(module, instance) {
#if ASSERTIONS
        // the table should be unchanged
        assert(wasmTable === originalTable);
#endif
#if PTHREADS
        if (!ENVIRONMENT_IS_PTHREAD && libName) {
#if DYLINK_DEBUG
          dbg('registering sharedModules:', libName)
#endif
          // cache all loaded modules in `sharedModules`, which gets passed
          // to new workers when they are created.
          sharedModules[libName] = module;
        }
#endif
        // Register sparse addresses before scanning or populating GOT entries.
        BreakaLazyTable.registerModule(instance.exports, tableBase, lazyMetadata);
        // add new entries to functionsInTableMap
        updateTableMap(tableBase, metadata.tableSize);
        moduleExports = relocateExports(instance.exports, memoryBase);
        updateGOT(moduleExports);
#if ASYNCIFY
        moduleExports = Asyncify.instrumentWasmExports(moduleExports);
#endif
        if (!flags.allowUndefined) {
          reportUndefinedSymbols();
        }
#if STACK_OVERFLOW_CHECK >= 2
        // If the runtime has already been initialized we set the stack limits
        // now.  Otherwise this is delayed until `setDylinkStackLimits` is
        // called after initialization.
        if (moduleExports['__set_stack_limits'] && runtimeInitialized) {
          moduleExports['__set_stack_limits']({{{ to64('_emscripten_stack_get_base()') }}}, {{{ to64('_emscripten_stack_get_end()') }}});
        }
#endif

#if MAIN_MODULE
        function addEmAsm(addr, body) {
          var args = [];
          for (var arity = 0; ; arity++) {
            var argName = '$' + arity;
            if (!body.includes(argName)) break;
            args.push(argName);
          }
          args = args.join();
          var func = `(${args}) => { ${body} };`;
#if DYLINK_DEBUG
          dbg('adding new EM_ASM constant at:', ptrToString(start));
#endif
          {{{ makeEval('ASM_CONSTS[start] = eval(func)') }}};
        }

        // Add any EM_ASM functions that exist in the side module
        if ('__start_em_asm' in moduleExports) {
          var start = moduleExports['__start_em_asm'].value;
          var stop = moduleExports['__stop_em_asm'].value;
#if CAN_ADDRESS_2GB
          start >>>= 0;
          stop >>>= 0;
#else
          {{{ from64('start') }}}
          {{{ from64('stop') }}}
#endif
          while (start < stop) {
            var jsString = UTF8ToString(start);
            addEmAsm(start, jsString);
            start = HEAPU8.indexOf(0, start) + 1;
          }
        }

        function addEmJs(name, cSig, body) {
          // The signature here is a C signature (e.g. "(int foo, char* bar)").
          // See `create_em_js` in emcc.py` for the build-time version of this
          // code.
          var jsArgs = [];
          cSig = cSig.slice(1, -1)
          if (cSig != 'void') {
            cSig = cSig.split(',');
            for (var arg of cSig) {
              var jsArg = arg.split(' ').pop();
              jsArgs.push(jsArg.replaceAll('*', ''));
            }
          }
          var func = `(${jsArgs}) => ${body};`;
#if DYLINK_DEBUG
          dbg(`adding new EM_JS function: ${jsArgs} = ${func}`);
#endif
          {{{ makeEval('moduleExports[name] = eval(func)') }}};
        }

        for (var name in moduleExports) {
          if (name.startsWith('__em_js__')) {
            var start = moduleExports[name].value
            var jsString = UTF8ToString({{{ from64Expr('start') }}});
            // EM_JS strings are stored in the data section in the form
            // SIG<::>BODY.
            var [sig, body] = jsString.split('<::>');
            addEmJs(name.replace('__em_js__', ''), sig, body);
            delete moduleExports[name];
          }
        }
#endif

        // initialize the module
#if PTHREADS
        // Only one thread should call __wasm_call_ctors, but all threads need
        // to call _emscripten_tls_init
        registerTLSInit(moduleExports['_emscripten_tls_init'], instance.exports, metadata)
        if (firstLoad) {
#endif
          var applyRelocs = moduleExports['__wasm_apply_data_relocs'];
          if (applyRelocs) {
            if (runtimeInitialized) {
#if DYLINK_DEBUG
              dbg('running __wasm_apply_data_relocs');
#endif
              applyRelocs();
            } else {
#if DYLINK_DEBUG
              dbg('delaying __wasm_apply_data_relocs');
#endif
              __RELOC_FUNCS__.push(applyRelocs);
            }
          }
          var init = moduleExports['__wasm_call_ctors'];
          if (init) {
            if (runtimeInitialized) {
#if DYLINK_DEBUG
              dbg('running __wasm_call_ctors');
#endif
              init();
            } else {
#if DYLINK_DEBUG
              dbg('delaying __wasm_call_ctors');
#endif
              // we aren't ready to run compiled code yet
              addOnPostCtor(init);
            }
          }
#if PTHREADS
        }
#endif
        return moduleExports;
      }

      if (flags.loadAsync) {
        return (async () => {
          var instance;
          if (binary instanceof WebAssembly.Module) {
            instance = new WebAssembly.Instance(binary, info);
          } else {
            // Destructuring assignment without declaration has to be wrapped
            // with parens or parser will treat the l-value as an object
            // literal instead.
            ({ module: binary, instance } = await WebAssembly.instantiate(binary, info));
          }
          return postInstantiation(binary, instance);
        })();
      }

      var module = binary instanceof WebAssembly.Module ? binary : new WebAssembly.Module(binary);
      var instance = new WebAssembly.Instance(module, info);
      return postInstantiation(module, instance);
    }

    // We need to set rpath in flags based on the current library's rpath.
    // We can't mutate flags or else if a depends on b and c and b depends on d,
    // then c will be loaded with b's rpath instead of a's.
    flags = {...flags, rpath: { parentLibPath: libName, paths: metadata.runtimePaths }}
    // now load needed libraries and the module itself.
    if (flags.loadAsync) {
      return metadata.neededDynlibs
        .reduce((chain, needed) => chain.then(() => {
#if FILESYSTEM
          needed = findLibraryFS(needed, flags.rpath) ?? needed;
#endif
          return loadDynamicLibrary(needed, flags, localScope);
        }), Promise.resolve())
        .then(loadModule);
    }

    for (var needed of metadata.neededDynlibs) {
#if FILESYSTEM
      needed = findLibraryFS(needed, flags.rpath) ?? needed;
#endif
      loadDynamicLibrary(needed, flags, localScope)
    }
    return loadModule();
  },

});
