// Modified by John Henry (johnhenry/celld fork), 2026: CryptoKey state in internal slots; usages and algorithm checked before each operation, as workerd and the Web Crypto spec do, with workerd's error messages (fork patch: Web Crypto key checks). The key paths use built-ins captured at bootstrap, key bytes reach the host as typed arrays, SubtleCrypto methods check their receiver, and RSA-PSS validates saltLength as workerd does (fork patch: Web Crypto robustness). See FORK.md.
// Portions adapted from Cello (github.com/ryuzcorp/cello) commits a77ec43 and 703b088, Copyright Ryuz Corp, Apache-2.0.
// Web Crypto implementation for the embedded runtime.
//
// The common WebCrypto paths use typed-array host ops.
// Cells keeps a second, JSON-shaped op for Workers-compatible algorithms that
// require structured arguments (RSA-OAEP, ECDSA, and Ed25519). Key bytes do
// not ride in that JSON: they cross beside it as typed arrays.
(function () {
  const _randomValues = $$randomValues;
  const _digest = $$digest;
  const _hmacSign = $$hmacSign;
  const _hmacVerify = $$hmacVerify;
  const _aesEncrypt = $$aesEncrypt;
  const _aesDecrypt = $$aesDecrypt;

  // The built-ins the key paths use, captured here. This script runs at
  // isolate bootstrap, before any guest code, so these are the originals
  // whatever a Worker later does to `JSON`, `WeakMap.prototype`,
  // `Array.prototype`, the typed-array accessors or the global constructors.
  // Key material, key slots and the checks that guard them only ever go
  // through these (the way Node's primordials work), so a replaced or
  // wrapped built-in sees neither key bytes nor a chance to change a check.
  // Two rules keep it that way: no array destructuring, spread or `for...of`
  // over internal values (they run `Array.prototype[Symbol.iterator]`), and
  // internal records have a null prototype (a missing property never reaches
  // an `Object.prototype` getter).
  const _uncurryThis = Function.prototype.bind.bind(Function.prototype.call);
  const _JSONStringify = JSON.stringify;
  const _JSONParse = JSON.parse;
  const _ObjectFreeze = Object.freeze;
  const _ObjectDefineProperties = Object.defineProperties;
  const _ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const _ObjectGetPrototypeOf = Object.getPrototypeOf;
  const _ObjectSetPrototypeOf = Object.setPrototypeOf;
  const _ObjectKeys = Object.keys;
  const _ArrayIsArray = Array.isArray;
  const _ArrayPrototypeIncludes = _uncurryThis(Array.prototype.includes);
  const _ArrayPrototypePush = _uncurryThis(Array.prototype.push);
  const _WeakMap = WeakMap;
  const _WeakMapPrototypeGet = _uncurryThis(WeakMap.prototype.get);
  const _WeakMapPrototypeSet = _uncurryThis(WeakMap.prototype.set);
  const _WeakMapPrototypeHas = _uncurryThis(WeakMap.prototype.has);
  const _Set = Set;
  const _SetPrototypeHas = _uncurryThis(Set.prototype.has);
  const _String = String;
  const _StringPrototypeToUpperCase = _uncurryThis(String.prototype.toUpperCase);
  const _Number = Number;
  const _NumberIsInteger = Number.isInteger;
  const _NumberIsFinite = Number.isFinite;
  const _MathTrunc = Math.trunc;
  const _BigInt = BigInt;
  const _Symbol = Symbol;
  const _Uint8Array = Uint8Array;
  const _getter = (prototype, name) =>
    _uncurryThis(_ObjectGetOwnPropertyDescriptor(prototype, name).get);
  const _TypedArrayPrototype = _ObjectGetPrototypeOf(Uint8Array.prototype);
  const _TypedArrayBuffer = _getter(_TypedArrayPrototype, "buffer");
  const _TypedArrayByteOffset = _getter(_TypedArrayPrototype, "byteOffset");
  const _TypedArrayByteLength = _getter(_TypedArrayPrototype, "byteLength");
  const _TypedArrayLength = _getter(_TypedArrayPrototype, "length");
  const _TypedArrayPrototypeSet = _uncurryThis(_TypedArrayPrototype.set);
  const _DataViewBuffer = _getter(DataView.prototype, "buffer");
  const _DataViewByteOffset = _getter(DataView.prototype, "byteOffset");
  const _DataViewByteLength = _getter(DataView.prototype, "byteLength");
  const _ArrayBufferByteLength = _getter(ArrayBuffer.prototype, "byteLength");
  const _ArrayBufferIsView = ArrayBuffer.isView;
  const _DOMException = DOMException;
  const _TypeError = TypeError;
  const _TextEncoder = TextEncoder;
  const _TextEncoderPrototypeEncode = _uncurryThis(TextEncoder.prototype.encode);
  const _textDecodeOnce = $$textDecoderDecodeOnce;
  const _cryptoOperation = __crypto_operation;
  const _markUnserializable = __mark_unserializable;
  const _hkdf = $$hkdf;
  const _pbkdf2 = $$pbkdf2;
  const _timingSafeEqual = $$timingSafeEqual;

  // A plain Uint8Array view over an ArrayBuffer or any ArrayBufferView
  // (typed array or DataView), or undefined for anything else. Reads only
  // the captured accessors, so it can take key bytes.
  function _isArrayBuffer(value) {
    try {
      _ArrayBufferByteLength(value);
      return true;
    } catch {
      return false;
    }
  }

  function _viewOf(value) {
    if (_isArrayBuffer(value)) return new _Uint8Array(value);
    if (!_ArrayBufferIsView(value)) return undefined;
    let buffer, offset, length;
    try {
      buffer = _TypedArrayBuffer(value);
      offset = _TypedArrayByteOffset(value);
      length = _TypedArrayByteLength(value);
    } catch {
      buffer = _DataViewBuffer(value);
      offset = _DataViewByteOffset(value);
      length = _DataViewByteLength(value);
    }
    return new _Uint8Array(buffer, offset, length);
  }

  function _toBuf(data) {
    const view = _viewOf(data);
    if (view === undefined) {
      throw new _TypeError("expected an ArrayBuffer or ArrayBufferView");
    }
    return view;
  }

  function _isBufferSource(data) {
    return _isArrayBuffer(data) || _ArrayBufferIsView(data);
  }

  // A detached copy. `set` from a typed array runs no guest code, where
  // `slice()` would consult the guest-writable `constructor`.
  function _copyBytes(view) {
    const out = new _Uint8Array(_TypedArrayLength(view));
    _TypedArrayPrototypeSet(out, view);
    return out;
  }

  // The answer handed back to the caller. A host op returns a view over a
  // buffer of exactly its own size, which is used as is; anything else is
  // copied first, so the caller never holds a buffer the key also uses.
  function _freshArrayBuffer(view) {
    const buffer = _TypedArrayBuffer(view);
    if (
      _TypedArrayByteOffset(view) === 0 &&
      _TypedArrayByteLength(view) === _ArrayBufferByteLength(buffer)
    ) {
      return buffer;
    }
    return _TypedArrayBuffer(_copyBytes(view));
  }

  function _copyToArrayBuffer(view) {
    return _TypedArrayBuffer(_copyBytes(view));
  }

  // Bytes the host answered as a JSON array of numbers. The array came from
  // the captured JSON.parse, so every element is an own property.
  function _bytesFromArray(array) {
    const length = array.length;
    const out = new _Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = array[i];
    return out;
  }

  // A guest-supplied byte source as the JSON number array the host reads.
  // Only for the caller's own data (what to sign, a signature, a label), never
  // for key bytes, which go beside the JSON as typed arrays.
  function _dataArray(view) {
    const length = _TypedArrayLength(view);
    const out = [];
    for (let i = 0; i < length; i++) _ArrayPrototypePush(out, view[i]);
    return out;
  }

  // The JSON-shaped host op. `name0`/`view0` and `name1`/`view1` are key
  // bytes, handed over as typed arrays and merged into the input by the host
  // under those names.
  function _extra(operation, input, name0, view0, name1, view1) {
    const json = _JSONStringify(input);
    const out = name1 !== undefined
      ? _cryptoOperation(operation, json, name0, view0, name1, view1)
      : name0 !== undefined
        ? _cryptoOperation(operation, json, name0, view0)
        : _cryptoOperation(operation, json);
    return _JSONParse(out);
  }

  // MD5 is not in the Web Crypto spec; Cloudflare accepts it for `digest`
  // and DigestStream, and the host op has always implemented it.
  const _CRC_ALGS = new _Set(["CRC32", "CRC32C", "CRC64NVME"]);
  const _DIGEST_ALGS = new _Set([
    "SHA-1", "SHA-256", "SHA-384", "SHA-512", "MD5",
  ]);
  const _SECRET_KEY_ALGS = new _Set(
    ["HMAC", "AES-GCM", "AES-CBC", "AES-CTR"],
  );
  const _has = (set, value) => _SetPrototypeHas(set, value);
  // Cloudflare accepts its own pre-standard curve spellings beside the
  // standard ones.
  const _curveName = (curve) =>
    curve === "NODE-ED25519" ? "Ed25519" : _String(curve ?? "");
  // The curves celld carries, under every spelling Web Crypto and Node use.
  const _EC_CURVES = {
    __proto__: null,
    "P-256": "P-256", "prime256v1": "P-256", "secp256r1": "P-256",
    "P-384": "P-384", "secp384r1": "P-384",
    "P-521": "P-521", "secp521r1": "P-521",
  };
  const _canonicalEcCurve = (curve) => _EC_CURVES[_curveName(curve)];
  // The asymmetric algorithms, as the uppercased name `_algorithmName`
  // produces mapped to the spelling `key.algorithm.name` reports. The
  // uppercased form is for lookup only: echoing it back names an algorithm
  // no library recognizes, because `RSASSA-PKCS1-V1_5` is not the Web
  // Crypto spelling of `RSASSA-PKCS1-v1_5`.
  const _ASYM_NAMES = {
    __proto__: null,
    "RSASSA-PKCS1-V1_5": "RSASSA-PKCS1-v1_5",
    "RSA-OAEP": "RSA-OAEP",
    "RSA-PSS": "RSA-PSS",
    "ECDSA": "ECDSA",
    "ECDH": "ECDH",
    "ED25519": "Ed25519",
    // Cloudflare's pre-standard spelling reports itself back, because a
    // caller that asked with it matches on what it asked for -- which is
    // what the upstream `eddsa_test` group pins.
    "NODE-ED25519": "NODE-ED25519",
    "X25519": "X25519",
  };
  // The one signature algorithm over Curve25519, under both spellings. Its
  // two names share every host op, so sign, verify and generate look the
  // algorithm up here rather than testing two strings each.
  const _ED25519_ALGS = new _Set(["ED25519", "NODE-ED25519"]);
  // The Secure Curves, whose `raw` Web Crypto form is the bare 32-byte
  // public point rather than a DER document.
  const _OKP_CURVES = { __proto__: null, "ED25519": "Ed25519",
    "NODE-ED25519": "Ed25519", "X25519": "X25519" };
  // Algorithms whose keys are asymmetric, whatever celld can then *do* with
  // them: import validates the key, and an unsupported operation throws
  // later at sign/verify/encrypt rather than here. Derived from the table
  // above, not written twice: an algorithm that imports but has no reported
  // spelling would report the uppercased lookup key.
  const _ASYM_ALGS = new _Set(_ObjectKeys(_ASYM_NAMES));

  function _algorithmName(algorithm) {
    return _StringPrototypeToUpperCase(_String(
      typeof algorithm === "string" ? algorithm : algorithm?.name || "",
    ));
  }

  // The caller's spelling of the algorithm, for the message Web Crypto raises
  // when it does not match the key. Web IDL keeps the string the caller wrote;
  // only the comparison is case-insensitive.
  function _requestedAlgorithmName(algorithm) {
    if (algorithm !== null && typeof algorithm === "object") {
      const name = algorithm.name;
      return name === undefined ? "" : _String(name);
    }
    return _String(algorithm);
  }

  // Web IDL argument errors, in workerd's exact text: a Worker that catches a
  // `TypeError` and matches the message keeps working. The type names are the
  // IDL ones (`CryptoKey`, `BufferSource`, `Array`), not the JS constructors.
  function _argumentTypeError(method, index, type) {
    return new _TypeError(
      `Failed to execute '${method}' on 'SubtleCrypto': parameter ${index} ` +
        `is not of type '${type}'.`,
    );
  }

  function _requireAlgorithm(algorithm, interfaceName) {
    if (algorithm === undefined || algorithm === null) {
      throw new _TypeError(
        `Cannot initialize ${interfaceName} with required members from an ` +
          "undefined or null value.",
      );
    }
  }

  function _requireCryptoKey(method, index, key) {
    // Internal-slot membership, not `instanceof`: a forged object with
    // `CryptoKey.prototype` in its chain has no slots and is refused.
    if (!_WeakMapPrototypeHas(_KEY_SLOTS, key)) {
      throw _argumentTypeError(method, index, "CryptoKey");
    }
    return key;
  }

  function _requireBufferSource(method, index, data) {
    if (!_isBufferSource(data)) {
      throw _argumentTypeError(method, index, "BufferSource");
    }
    return data;
  }

  function _requireUsages(method, index, usages) {
    if (!_ArrayIsArray(usages)) {
      throw _argumentTypeError(method, index, "Array");
    }
    // Web IDL converts each entry to a KeyUsage string, and the key stores its
    // usages as a set: a duplicate is kept once.
    const out = [];
    const length = usages.length;
    for (let i = 0; i < length; i++) {
      const usage = _String(usages[i]);
      if (!_ArrayPrototypeIncludes(out, usage)) _ArrayPrototypePush(out, usage);
    }
    return out;
  }

  // Web IDL's `long` conversion as workerd applies it to the numeric members
  // it reads (RSA-PSS `saltLength`, PBKDF2 `iterations`, a derive length):
  // NaN and the infinities are 0, a fraction truncates, and a finite value
  // outside a 32-bit integer is a TypeError with workerd's text. undefined
  // and null pass through.
  function _idlLong(value) {
    if (value === undefined || value === null) return value;
    const number = _Number(value);
    if (!_NumberIsFinite(number)) return 0;
    if (number < -2147483648 || number > 2147483647) {
      throw new _TypeError(
        "Value out of range. Must be between -2147483648 and 2147483647 " +
          "(inclusive).",
      );
    }
    return _MathTrunc(number) + 0;
  }

  // The range half of the same conversion, for members whose own checks
  // below already read the value as a number: a value no `long` can hold is
  // refused before it can size an allocation.
  function _checkIdlLongRange(value) {
    _idlLong(value);
    return value;
  }

  // The usages Web Crypto lets each algorithm's key carry, split by the key's
  // type. A public key has no operation of its own for ECDH/X25519, so its
  // list is empty and only the private half derives. workerd's importKey,
  // generateKey and deriveKey reject anything else with a SyntaxError.
  const _KEY_USAGES = {
    __proto__: null,
    "HMAC": { __proto__: null, secret: ["sign", "verify"] },
    "AES-GCM": { __proto__: null, secret: ["encrypt", "decrypt", "wrapKey", "unwrapKey"] },
    "AES-CBC": { __proto__: null, secret: ["encrypt", "decrypt", "wrapKey", "unwrapKey"] },
    "AES-CTR": { __proto__: null, secret: ["encrypt", "decrypt", "wrapKey", "unwrapKey"] },
    "HKDF": { __proto__: null, secret: ["deriveKey", "deriveBits"] },
    "PBKDF2": { __proto__: null, secret: ["deriveKey", "deriveBits"] },
    "RSASSA-PKCS1-V1_5": { __proto__: null, public: ["verify"], private: ["sign"] },
    "RSA-PSS": { __proto__: null, public: ["verify"], private: ["sign"] },
    "RSA-OAEP": {
      __proto__: null,
      public: ["encrypt", "wrapKey"],
      private: ["decrypt", "unwrapKey"],
    },
    "ECDSA": { __proto__: null, public: ["verify"], private: ["sign"] },
    "ECDH": { __proto__: null, public: [], private: ["deriveKey", "deriveBits"] },
    "ED25519": { __proto__: null, public: ["verify"], private: ["sign"] },
    "NODE-ED25519": { __proto__: null, public: ["verify"], private: ["sign"] },
    "X25519": { __proto__: null, public: [], private: ["deriveKey", "deriveBits"] },
  };

  // `allowed`, in its own order, restricted to the entries `requested` names.
  function _keptUsages(allowed, requested) {
    const kept = [];
    for (let i = 0; i < allowed.length; i++) {
      if (_ArrayPrototypeIncludes(requested, allowed[i])) {
        _ArrayPrototypePush(kept, allowed[i]);
      }
    }
    return kept;
  }

  // The name a key reports and the error messages use: `RSASSA-PKCS1-v1_5`,
  // not the uppercased lookup spelling.
  function _reportedAlgorithmName(name) {
    return _ASYM_NAMES[name] ?? name;
  }

  // Validates a key's requested usages for `type`, returning the deduplicated
  // list. `verb` is "import" or "generate"; workerd phrases both.
  function _checkedUsages(name, type, usages, verb, allowEmpty = false) {
    const reported = _reportedAlgorithmName(name);
    const allowed = (_KEY_USAGES[name] ?? { __proto__: null })[type] ?? [];
    for (let i = 0; i < usages.length; i++) {
      const usage = usages[i];
      if (!_ArrayPrototypeIncludes(allowed, usage)) {
        const subject = verb === "generate"
          ? reported
          : `${type} ${reported}`;
        throw new _DOMException(
          `Attempt to ${verb} ${subject} key with invalid usage "${usage}".`,
          "SyntaxError",
        );
      }
    }
    // The stored list follows the algorithm's own usage order, not the
    // caller's: workerd reports `["encrypt", "decrypt", "wrapKey",
    // "unwrapKey"]` for any input ordering of those four.
    const kept = _keptUsages(allowed, usages);
    // A secret or private key with no usage could never be used, so Web Crypto
    // refuses to make one; a public key may legitimately carry none.
    if (!allowEmpty && type !== "public" && kept.length === 0) {
      throw new _DOMException(
        "Secret/private CryptoKeys must have at least one usage.",
        "SyntaxError",
      );
    }
    return kept;
  }

  // generateKey's asymmetric form: every usage must belong to one of the two
  // halves, and the private half must keep at least one (workerd's own error,
  // not the generic empty-usages one).
  function _generateAsymmetricUsages(name, usages) {
    const reported = _reportedAlgorithmName(name);
    const table = _KEY_USAGES[name] ?? { __proto__: null };
    const publicAllowed = table.public ?? [];
    const privateAllowed = table.private ?? [];
    let anyPrivate = false;
    for (let i = 0; i < usages.length; i++) {
      const usage = usages[i];
      const isPrivate = _ArrayPrototypeIncludes(privateAllowed, usage);
      if (!_ArrayPrototypeIncludes(publicAllowed, usage) && !isPrivate) {
        throw new _DOMException(
          `Attempt to generate ${reported} key with invalid usage "${usage}".`,
          "SyntaxError",
        );
      }
      if (isPrivate) anyPrivate = true;
    }
    if (!anyPrivate) {
      throw new _DOMException(
        "Attempt to generate asymmetric keys with no valid private key usages.",
        "SyntaxError",
      );
    }
    return {
      __proto__: null,
      publicUsages: _keptUsages(publicAllowed, usages),
      privateUsages: _keptUsages(privateAllowed, usages),
    };
  }

  // Algorithm names compare case-insensitively. `NODE-ED25519` and `Ed25519`
  // stay two names here, as on workerd: a key made under one is refused under
  // the other.
  function _canonicalAlgorithmName(name) {
    return _StringPrototypeToUpperCase(_String(name ?? ""));
  }

  // The two checks every keyed operation makes, in workerd's order: the
  // requested algorithm must name the key's own, then the key must list the
  // operation's usage. Both read the key's internal slots, never its
  // guest-visible properties.
  function _checkKeyUsage(key, requestedName, usage) {
    const slots = _keySlots(key);
    const keyName = _String(slots.algorithm?.name ?? "");
    if (
      _canonicalAlgorithmName(requestedName) !==
        _canonicalAlgorithmName(keyName)
    ) {
      throw new _DOMException(
        `Requested algorithm "${requestedName}" does not match this ` +
          `CryptoKey's algorithm "${keyName}".`,
        "InvalidAccessError",
      );
    }
    if (!_ArrayPrototypeIncludes(slots.usages, usage)) {
      throw new _DOMException(
        `Requested key usage "${usage}" does not match any usage listed in ` +
          "this CryptoKey.",
        "InvalidAccessError",
      );
    }
  }

  function _notExtractable(key) {
    return new _DOMException(
      `Attempt to export non-extractable ` +
        `${_String(_keySlots(key).algorithm.name)} key.`,
      "InvalidAccessError",
    );
  }

  function _hashName(hash) {
    return _algorithmName(
      typeof hash === "string" ? hash : hash?.name || "SHA-256",
    );
  }

  function _notSupported(message) {
    return new _DOMException(message, "NotSupportedError");
  }

  function _operationError(message) {
    return new _DOMException(message, "OperationError");
  }

  function _rsaOaepLabel(algorithm) {
    const label = _toBuf(algorithm?.label ?? new _Uint8Array());
    try {
      _textDecodeOnce("utf-8", label, true, false);
    } catch {
      throw _notSupported("RSA-OAEP labels must contain UTF-8 bytes");
    }
    return _dataArray(label);
  }

  // A key's state lives only in these internal slots. The JS properties are
  // fresh copies built from the slots on every read, so guest code can
  // neither see the material of a non-extractable key nor change what an
  // operation uses by mutating a returned dictionary. The slots, the
  // material and the stored algorithm are null-prototype records.
  const _KEY_SLOTS = new _WeakMap();
  const _KEY_CONSTRUCTION = _Symbol("CryptoKey construction");

  function _keySlots(key) {
    const slots = _WeakMapPrototypeGet(_KEY_SLOTS, key);
    if (slots === undefined) throw new _TypeError("Illegal invocation");
    return slots;
  }

  // Key material as the slots hold it: the bytes (raw secret, or the
  // normalized PKCS#8/SPKI document of an asymmetric key) and, for an
  // asymmetric key, the parsed key type and details. Callers build it here
  // so no record that holds key bytes has a prototype.
  function _material(bytes, keyType, details) {
    const material = { __proto__: null, bytes };
    if (keyType !== undefined) material.keyType = keyType;
    if (details !== undefined) material.details = details;
    return material;
  }

  // The algorithm dictionary as the slots keep it: a deep, null-prototype,
  // frozen copy, so nothing a guest does to the dictionary it passed, or to
  // `Object.prototype`, changes what the key reports or does.
  function _slotAlgorithm(value) {
    if (_ArrayBufferIsView(value)) return _copyBytes(_toBuf(value));
    if (_ArrayIsArray(value)) {
      const copy = [];
      for (let i = 0; i < value.length; i++) {
        _ArrayPrototypePush(copy, _slotAlgorithm(value[i]));
      }
      return _ObjectFreeze(copy);
    }
    if (value !== null && typeof value === "object") {
      const copy = { __proto__: null };
      const names = _ObjectKeys(value);
      for (let i = 0; i < names.length; i++) {
        copy[names[i]] = _slotAlgorithm(value[names[i]]);
      }
      return _ObjectFreeze(copy);
    }
    return value;
  }

  // A detached copy of a key algorithm dictionary for the guest: arrays and
  // typed arrays are new, and the dictionaries are frozen ordinary objects so
  // a mutation cannot reach the slots. `Object.freeze` throws on a typed
  // array with elements, so views are copied but left extensible.
  function _copyKeyAlgorithm(value) {
    if (_ArrayBufferIsView(value)) return _copyBytes(value);
    if (_ArrayIsArray(value)) {
      const copy = [];
      for (let i = 0; i < value.length; i++) {
        _ArrayPrototypePush(copy, _copyKeyAlgorithm(value[i]));
      }
      return _ObjectFreeze(copy);
    }
    if (value !== null && typeof value === "object") {
      const copy = {};
      const names = _ObjectKeys(value);
      for (let i = 0; i < names.length; i++) {
        copy[names[i]] = _copyKeyAlgorithm(value[names[i]]);
      }
      return _ObjectFreeze(copy);
    }
    return value;
  }

  function _copyUsages(usages) {
    const copy = [];
    for (let i = 0; i < usages.length; i++) {
      _ArrayPrototypePush(copy, _String(usages[i]));
    }
    return copy;
  }

  // workerd does not serialize a CryptoKey: structuredClone(), storage and
  // RPC all throw this. The serializer behind storage and RPC would
  // otherwise read the four attributes and write a plain object, which
  // succeeds and comes back as something that is not a key.
  function _refuseSerialization() {
    throw new _DOMException(
      'Could not serialize object of type "CryptoKey". This type does ' +
        "not support serialization.",
      "DataCloneError",
    );
  }

  class CryptoKey {
    constructor(token, type, algorithm, extractable, usages, material) {
      if (token !== _KEY_CONSTRUCTION) {
        throw new _TypeError("Illegal constructor");
      }
      _WeakMapPrototypeSet(_KEY_SLOTS, this, {
        __proto__: null,
        type,
        algorithm: _slotAlgorithm(algorithm),
        extractable: !!extractable,
        usages: _ObjectFreeze(_copyUsages(usages || [])),
        material,
      });
      // Own enumerable accessors, so `Object.keys(key)` lists the four
      // attributes as workerd's own properties do; each read answers from
      // the slots, never from guest-writable state. Not configurable, so
      // nothing can stand a different getter in for one of them.
      const getter = (read) => ({
        __proto__: null,
        get() { return read(_keySlots(this)); },
        enumerable: true,
        configurable: false,
      });
      _ObjectDefineProperties(this, {
        __proto__: null,
        type: getter((slots) => slots.type),
        algorithm: getter((slots) => _copyKeyAlgorithm(slots.algorithm)),
        extractable: getter((slots) => slots.extractable),
        usages: getter((slots) => _ObjectFreeze(_copyUsages(slots.usages))),
      });
      _markUnserializable(this, _refuseSerialization);
    }
    get [Symbol.toStringTag]() { return "CryptoKey"; }
  }

  function _makeKey(type, algorithm, extractable, usages, material) {
    return new CryptoKey(
      _KEY_CONSTRUCTION, type, algorithm, extractable, usages, material);
  }

  // Web Crypto reports a key's algorithm as its *KeyAlgorithm dictionary,
  // built from the parsed key, not as the request the caller passed. An
  // RSA key carries RsaHashedKeyAlgorithm: the modulus length, the public
  // exponent as bytes, and the hash as `{ name }`. An EC key carries its
  // curve. A JOSE library reads `algorithm.hash.name` and `modulusLength`
  // to validate an RS256 key before it ever calls verify(), so a key that
  // echoes the request's hash string fails with a TypeError. The host
  // parses every asymmetric key, so its details are the source here.
  //
  // `algorithm` is the caller's request, or null when there is none -- a
  // node:crypto KeyObject crossing to Web Crypto has only the parsed key.
  // RSA is the one algorithm whose hash the key itself does not carry, so
  // the request is the only source for it and a missing one means SHA-256.
  function _keyAlgorithm(name, algorithm, keyType, details) {
    const reported = { name: _ASYM_NAMES[_algorithmName(name)] ?? name };
    if (keyType === "rsa") {
      // The exponent is reported as a Uint8Array, which is what
      // `crypto_preserve_public_exponent` fixed upstream -- an ArrayBuffer
      // here is the bug that flag names. The host sends a decimal string,
      // because JSON cannot carry the BigInt the exponent can reach.
      const exponent = [];
      for (let n = _BigInt(details.publicExponent); n; n >>= 8n) {
        _ArrayPrototypePush(exponent, _Number(n & 255n));
      }
      const bytes = new _Uint8Array(exponent.length);
      for (let i = 0; i < exponent.length; i++) {
        bytes[i] = exponent[exponent.length - 1 - i];
      }
      reported.modulusLength = details.modulusLength;
      reported.publicExponent = bytes;
      reported.hash = { name: _hashName(algorithm?.hash) };
    } else if (keyType === "ec") {
      // The host names the curve as node:crypto does; Web Crypto spells it
      // as the caller did, so map it back.
      reported.namedCurve =
        _canonicalEcCurve(details.namedCurve) ?? details.namedCurve;
    } else if (algorithm?.namedCurve !== undefined) {
      // Ed25519 and X25519 have one curve each, so the parsed key carries
      // no curve to report. Cloudflare still puts `namedCurve` on such a
      // key, and a caller that asked with `NODE-ED25519` matches on the
      // spelling it used, so the request's curve passes through.
      reported.namedCurve = algorithm.namedCurve;
    }
    return reported;
  }

  // The AES modes the host ops accept. `encrypt` and `decrypt` both test
  // against this one set, so neither can grow a mode the other refuses.
  const _AES_MODES = new _Set(["AES-GCM", "AES-CBC", "AES-CTR"]);
  const _AES_GCM_TAG_LENGTHS = new _Set([96, 104, 112, 120, 128]);
  const _RSA_OAEP_HASHES = new _Set([
    "SHA-1", "SHA-256", "SHA-384", "SHA-512",
  ]);
  const _HASH_BYTES = {
    __proto__: null,
    "SHA-1": 20, "SHA-256": 32, "SHA-384": 48, "SHA-512": 64,
  };

  // All three modes take the same typed-array host ops: the key, the IV or
  // counter block, and the data are all bytes, so nothing here crosses as
  // JSON. CBC is PKCS#7-padded and CTR is its own inverse, so `encrypting`
  // only matters for CBC.
  //
  // AES-CTR names its IV `counter`, and that block belongs to the caller.
  // The host copies every view it is given, so nothing on this path can
  // increment the caller's block in place.
  //
  // AES-GCM reports a failure by returning nothing, and this turns that into
  // the `OperationError` the Web Crypto specification names. The block modes
  // throw from the host with the cause, so they never reach that branch.
  //
  // Web IDL converts the algorithm dictionary before any other parameter, so
  // a missing or mistyped member is reported before the key is touched. The
  // texts are workerd's.
  function _aesValidate(name, algorithm, encrypting) {
    const field = name === "AES-CTR" ? "counter" : "iv";
    if (
      algorithm === null || algorithm === undefined ||
      algorithm[field] === undefined
    ) {
      throw new _TypeError(
        field === "iv"
          ? 'Missing field "iv" in "algorithm".'
          : 'Missing "counter" member in "algorithm".',
      );
    }
    const interfaceName = encrypting ? "EncryptAlgorithm" : "DecryptAlgorithm";
    const checkType = (member) => {
      const value = algorithm[member];
      if (value !== undefined && !_isBufferSource(value)) {
        throw new _TypeError(
          `Incorrect type for the '${member}' field on '${interfaceName}': ` +
            "the provided value is not of type 'BufferSource'.",
        );
      }
    };
    checkType(field);
    if (name === "AES-GCM") checkType("additionalData");
  }

  // Answers the host's Uint8Array; the public methods turn it into the
  // ArrayBuffer the caller gets, and unwrapKey imports it without it ever
  // leaving this module.
  function _aes(name, algorithm, key, data, encrypting) {
    const ivBytes = _toBuf(name === "AES-CTR" ? algorithm.counter : algorithm.iv);
    const ivLength = _TypedArrayByteLength(ivBytes);
    if (name === "AES-GCM" && ivLength === 0) {
      throw new _DOMException("AES-GCM IV must not be empty.", "OperationError");
    }
    if (name === "AES-CBC" && ivLength !== 16) {
      throw _operationError(
        `AES-CBC IV must be 16 bytes long (provided ${ivLength} bytes).`,
      );
    }
    if (name === "AES-CTR" && ivLength !== 16) {
      throw _operationError(
        "Counter must have length of 16 bytes " +
          `(provided ${ivLength}).`,
      );
    }
    const tagLength = name === "AES-GCM"
      ? _Number(algorithm.tagLength ?? 128)
      : 128;
    if (name === "AES-GCM" && !_has(_AES_GCM_TAG_LENGTHS, tagLength)) {
      throw _operationError("Invalid AES-GCM tag length " + tagLength + ".");
    }
    const run = encrypting ? _aesEncrypt : _aesDecrypt;
    const out = run(
      name,
      _keySlots(key).material.bytes,
      ivBytes,
      _toBuf(data),
      name === "AES-GCM"
        ? _toBuf(algorithm.additionalData ?? new _Uint8Array())
        : new _Uint8Array(),
      tagLength / 8,
    );
    if (!out) {
      throw _operationError(
        name + (encrypting ? " encrypt failed" : " decrypt failed"),
      );
    }
    return out;
  }

  // The operations themselves, without the argument and key checks. They are
  // module-private, not methods: `deriveKey`, `wrapKey` and `unwrapKey` run
  // them after checking their own usage (`deriveKey`, `wrapKey`,
  // `unwrapKey`), as the spec does, and guest code can neither reach them to
  // skip the checks the public methods make nor stand in for them by
  // replacing a `SubtleCrypto.prototype` method.

  // ECDH and X25519 check the peer key before deriving, with workerd's
  // messages: it must be a public key of the same algorithm and, for ECDH,
  // on the same curve.
  function _checkPeerKey(name, baseKey, publicKey) {
    if (!_WeakMapPrototypeHas(_KEY_SLOTS, publicKey)) {
      throw new _TypeError(name + " requires a public key in algorithm.public");
    }
    const base = _keySlots(baseKey), peer = _keySlots(publicKey);
    if (peer.type !== "public") {
      throw new _DOMException(
        `The provided key has type "${peer.type}", not "public"`,
        "InvalidAccessError",
      );
    }
    const baseName = _String(base.algorithm?.name ?? "");
    const peerName = _String(peer.algorithm?.name ?? "");
    if (_canonicalAlgorithmName(baseName) !== _canonicalAlgorithmName(peerName)) {
      throw new _DOMException(
        name === "X25519"
          ? `Base ${baseName} private key cannot be used to derive a key ` +
            `from a peer ${peerName} public key`
          : `Private key for derivation is using "${baseName}" while ` +
            `public key is using "${peerName}".`,
        "InvalidAccessError",
      );
    }
    if (name === "ECDH") {
      const baseCurve = base.algorithm?.namedCurve;
      const peerCurve = peer.algorithm?.namedCurve;
      if (_canonicalEcCurve(baseCurve) !== _canonicalEcCurve(peerCurve)) {
        throw new _DOMException(
          `Private key for derivation is using curve "${baseCurve}" while ` +
            `public key is using "${peerCurve}".`,
          "InvalidAccessError",
        );
      }
    }
  }

  // ECDH. `length` may be null or undefined, a recent spec change: the
  // shared secret is the curve's field size, so there is a right answer
  // without being told one. A shorter length truncates, as the spec says.
  // HKDF and PBKDF2 have no natural output size, so for them a missing
  // or unaligned length is the OperationError the spec names. Answers a
  // Uint8Array that never leaves this module unless the caller asked for
  // the bits.
  function _deriveBits(algorithm, baseKey, length) {
    const name = _algorithmName(algorithm);
    if (name === "HKDF" || name === "PBKDF2") {
      const bits = _Number(length);
      if (!_NumberIsInteger(bits) || bits <= 0 || bits % 8 !== 0) {
        throw _operationError(
          `${name} requires a derived key length that is a multiple of ` +
            `eight (requested ${length}).`,
        );
      }
      const hash = _hashName(algorithm?.hash);
      if (!_has(_DIGEST_ALGS, hash)) {
        throw _notSupported("unsupported " + name + " hash: " + hash);
      }
      const ikm = _keySlots(baseKey).material.bytes;
      const salt = _toBuf(algorithm?.salt ?? new _Uint8Array());
      let out;
      if (name === "HKDF") {
        out = _hkdf(
          hash, ikm, salt,
          _toBuf(algorithm?.info ?? new _Uint8Array()), bits / 8);
        if (!out) {
          throw _operationError("HKDF deriveBits failed.");
        }
      } else {
        const iterations = _Number(_checkIdlLongRange(algorithm?.iterations));
        if (!_NumberIsInteger(iterations) || iterations <= 0) {
          throw _operationError(
            "PBKDF2 requires a positive iteration count " +
              `(requested ${algorithm?.iterations}).`,
          );
        }
        out = _pbkdf2(hash, ikm, salt, iterations, bits / 8);
      }
      return out;
    }
    if (name !== "ECDH" && name !== "X25519") {
      throw _notSupported("unsupported derive algorithm: " + name);
    }
    const publicKey = algorithm?.public;
    _checkPeerKey(name, baseKey, publicKey);
    // X25519 carries no `namedCurve`, so it cannot ride the curve match
    // `ecdh-derive` runs; its op is separate for that reason alone. Both
    // answer the raw shared secret, so everything below is shared.
    const shared = _bytesFromArray(_extra(
      name === "X25519" ? "x25519-derive" : "ecdh-derive", {},
      "private", _keySlots(baseKey).material.bytes,
      "public", _keySlots(publicKey).material.bytes,
    ).bytes);
    if (length === null || length === undefined) return shared;
    const bytes = _Number(length) / 8;
    if (
      !_NumberIsInteger(bytes) || bytes < 0 ||
      bytes > _TypedArrayLength(shared)
    ) {
      throw _operationError("requested length exceeds the derived secret");
    }
    return _copyBytes(new _Uint8Array(_TypedArrayBuffer(shared), 0, bytes));
  }

  // RSA-OAEP through the host. A failure is workerd's OperationError, not
  // the host's message: what went wrong with someone else's ciphertext is
  // not the caller's business beyond that it failed.
  function _rsaOaep(operation, algorithm, key, bytes) {
    const slots = _keySlots(key);
    const hash = _hashName(slots.algorithm?.hash);
    if (!_has(_RSA_OAEP_HASHES, hash)) {
      throw _notSupported("unsupported RSA-OAEP hash: " + hash);
    }
    const input = {
      data: _dataArray(bytes),
      hash,
      label: _rsaOaepLabel(algorithm),
    };
    let result;
    try {
      result = _extra(operation, input, "key", slots.material.bytes);
    } catch {
      throw _operationError("RSA-OAEP failed encrypt/decrypt.");
    }
    return _bytesFromArray(result.bytes);
  }

  function _encrypt(algorithm, key, bytes) {
    const name = _algorithmName(algorithm);
    if (_has(_AES_MODES, name)) {
      return _aes(name, algorithm, key, bytes, true);
    }
    if (name === "RSA-OAEP") {
      return _rsaOaep("rsa-oaep-encrypt", algorithm, key, bytes);
    }
    throw _notSupported("unsupported encrypt algorithm: " + name);
  }

  function _decrypt(algorithm, key, bytes) {
    const name = _algorithmName(algorithm);
    if (_has(_AES_MODES, name)) {
      return _aes(name, algorithm, key, bytes, false);
    }
    if (name === "RSA-OAEP") {
      return _rsaOaep("rsa-oaep-decrypt", algorithm, key, bytes);
    }
    throw _notSupported("unsupported decrypt algorithm: " + name);
  }

  // RSA-PSS's `saltLength`, which Web Crypto makes an explicit parameter on
  // both halves; workerd refuses to sign or verify without it, converts it
  // as a Web IDL `long`, and refuses a negative one. Signing also needs room
  // for it in the key: emLen - hLen - 2 bytes at most.
  function _rsaPssSaltLength(algorithm, slots, signing) {
    if (algorithm?.saltLength === undefined) {
      const message =
        "Failed to provide salt for RSA-PSS key operation which requires " +
        "a salt";
      throw signing
        ? new _DOMException(message, "DataError")
        : new _TypeError(message);
    }
    const salt = _idlLong(algorithm.saltLength) ?? 0;
    if (salt < 0) {
      throw new _DOMException(
        `SaltLength for RSA-PSS must be non-negative (provided ${salt}).`,
        "DataError",
      );
    }
    if (signing) {
      const modulusBits = _Number(slots.algorithm?.modulusLength);
      const hashBytes = _HASH_BYTES[_hashName(slots.algorithm?.hash)] ?? 0;
      const emLength = _MathTrunc((modulusBits - 1 + 7) / 8);
      if (salt > emLength - hashBytes - 2) {
        throw _operationError(
          "key too small for signing with given digest and salt length");
      }
    }
    return salt;
  }

  // A JWK that crossed a key wrap: parsed with the captured JSON.parse into
  // null-prototype records, so reading a member it lacks never runs a getter
  // on `Object.prototype` with the key in hand.
  function _nullPrototypeReviver(_key, value) {
    if (value !== null && typeof value === "object") {
      _ObjectSetPrototypeOf(value, null);
    }
    return value;
  }

  function _parseWrappedJwk(bytes) {
    return _JSONParse(
      _textDecodeOnce("utf-8", bytes, false, false), _nullPrototypeReviver);
  }

  function _digestImpl(argumentCount, algorithm, data) {
    // Web IDL's union conversion: an omitted argument is not a
    // `string or HashAlgorithm`, while an explicit undefined or null cannot
    // initialize the dictionary, and workerd names the cases differently.
    if (argumentCount === 0) {
      throw new _TypeError(
        "Failed to execute 'digest' on 'SubtleCrypto': parameter 1 is not " +
          "of type 'string or HashAlgorithm'.",
      );
    }
    if (algorithm === undefined || algorithm === null) {
      throw new _TypeError(
        "Cannot initialize HashAlgorithm with required members from an " +
          "undefined or null value.",
      );
    }
    const name = _algorithmName(algorithm);
    if (!_has(_DIGEST_ALGS, name)) {
      throw _notSupported(
        "Unrecognized or unimplemented digest algorithm requested.");
    }
    return _freshArrayBuffer(
      _digest(name, _toBuf(_requireBufferSource("digest", 2, data))));
  }

  // importKey, also the second half of deriveKey and unwrapKey: there
  // `keyData` is a Uint8Array or a null-prototype JWK this module made, and
  // nothing below hands it to guest code.
  function _importKeyImpl(format, keyData, algorithm, extractable, usages) {
    // Web IDL converts `keyData` (parameter 2) before the algorithm
    // (parameter 3). A buffer-based format needs a BufferSource, `jwk`
    // needs a JsonWebKey; workerd words each case.
    const isBuffer = _isBufferSource(keyData);
    if (keyData === undefined || keyData === null) {
      throw new _TypeError(
        "Cannot initialize JsonWebKey with required members from an " +
          "undefined or null value.",
      );
    }
    if (!isBuffer && typeof keyData !== "object") {
      throw _argumentTypeError(
        "importKey", 2, "BufferSource or JsonWebKey");
    }
    if (!isBuffer && format !== "jwk") {
      throw new _TypeError(
        "Import data provided for buffer-based import formats must be a " +
          "buffer source.",
      );
    }
    _requireAlgorithm(algorithm, "ImportKeyAlgorithm");
    const name = _algorithmName(algorithm);
    const requested = _requireUsages("importKey", 5, usages);
    if (
      format !== "raw" && format !== "spki" && format !== "pkcs8" &&
      format !== "jwk"
    ) {
      throw _notSupported(`Unrecognized key import format "${format}".`);
    }
    // Every import answer goes through this: the usages are validated
    // against the algorithm and the key's type right where the key is
    // built, so no branch can return a key with a usage it cannot honour.
    const make = (type, algorithmDict, extractableValue, material) =>
      _makeKey(
        type, algorithmDict, extractableValue,
        _checkedUsages(name, type, requested, "import"), material,
      );
    if (format === "raw" && (name === "HKDF" || name === "PBKDF2")) {
      // An unusable usage is reported before the extractability rule; a
      // valid one then hits it, because the spec makes KDF secrets
      // non-extractable so the password material cannot come back out.
      const keyUsages = _checkedUsages(
        name, "secret", requested, "import", true);
      if (extractable) {
        throw new _DOMException(
          name + " key cannot be extractable.", "SyntaxError");
      }
      if (keyUsages.length === 0) {
        throw new _DOMException(
          "Secret/private CryptoKeys must have at least one usage.",
          "SyntaxError",
        );
      }
      return _makeKey(
        "secret", { name }, false, keyUsages,
        _material(_copyBytes(_toBuf(keyData))),
      );
    }
    if (format === "raw" && _has(_SECRET_KEY_ALGS, name)) {
      const raw = _copyBytes(_toBuf(keyData));
      const bits = _TypedArrayByteLength(raw) * 8;
      const normalized = name === "HMAC"
        ? { name, hash: { name: _hashName(algorithm?.hash) }, length: bits }
        : { name, length: bits };
      return make("secret", normalized, extractable, _material(raw));
    }
    // A Secure Curves public key has a `raw` form: the 32-byte point on
    // its own. It is checked before the asymmetric block below, because
    // that block reads `raw` bytes as a DER document and can only report a
    // parse failure for them.
    if (format === "raw" && _OKP_CURVES[name] !== undefined) {
      const imported = _extra("asym-key-import", {
        format: "raw",
        type: _OKP_CURVES[name],
        visibility: "public",
        passphrase: null,
      }, "key", _toBuf(keyData));
      return make(
        "public",
        _keyAlgorithm(name, algorithm, imported.keyType, imported.details),
        extractable,
        _material(
          _bytesFromArray(imported.der), imported.keyType, imported.details),
      );
    }
    // A JWK's `alg` names the algorithm it was made for. Anything that is
    // not a string is not an algorithm name, and importing it would leave
    // a key claiming to be something it cannot be. Web Crypto ignores a
    // mismatched `alg` on EC keys, so only the type is checked here.
    if (format === "jwk" && keyData?.alg !== undefined &&
        typeof keyData.alg !== "string") {
      throw new _DOMException(
        `Unrecognized or unimplemented algorithm "${_String(keyData.alg)}"`,
        "NotSupportedError",
      );
    }
    // Asymmetric keys go through the same host import node:crypto uses, so
    // the CryptoKey carries the key type and details beside its bytes.
    // KeyObject.from() then sees a real asymmetric key rather than opaque
    // material, and the key is validated at import instead of at first use.
    if (
      (format === "spki" || format === "pkcs8" ||
        format === "jwk") &&
      _has(_ASYM_ALGS, name)
    ) {
      const jwk = format === "jwk";
      const visibility =
        format === "pkcs8" || (jwk && keyData?.d !== undefined)
          ? "private"
          : "public";
      const input = {
        format: jwk ? "jwk" : "der",
        type: jwk ? null : format,
        visibility,
        passphrase: null,
      };
      let imported;
      if (jwk) {
        input.key = keyData;
        imported = _extra("asym-key-import", input);
      } else {
        imported = _extra("asym-key-import", input, "key", _toBuf(keyData));
      }
      return make(
        visibility,
        _keyAlgorithm(name, algorithm, imported.keyType, imported.details),
        extractable,
        _material(
          _bytesFromArray(imported.der), imported.keyType, imported.details),
      );
    }
    throw _notSupported(
      `Unrecognized key import algorithm ` +
        `"${_requestedAlgorithmName(algorithm)}" requested.`);
  }

  function _exportKeyImpl(format, key) {
    _requireCryptoKey("exportKey", 2, key);
    const slots = _keySlots(key);
    const material = slots.material;
    // The `raw` form of a Secure Curves public key is its 32-byte point.
    // The branch below answers every `raw` request from the stored bytes,
    // which for an asymmetric key are its SPKI document -- so without this
    // arm an X25519 peer key exports as 44 bytes that no counterpart can
    // read, and nothing reports an error.
    if (format === "raw" && slots.type === "public" &&
        (material.keyType === "ed25519" || material.keyType === "x25519")) {
      if (!slots.extractable) {
        throw _notExtractable(key);
      }
      return _freshArrayBuffer(_bytesFromArray(_extra(
        "asym-key-raw-public", {}, "der", material.bytes).bytes));
    }
    if (format === "raw" && material.bytes) {
      if (!slots.extractable) {
        throw _notExtractable(key);
      }
      return _copyToArrayBuffer(material.bytes);
    }
    // Asymmetric keys export from their normalized DER: spki and pkcs8 as
    // they are stored, jwk through the host.
    if (material.keyType !== undefined) {
      if (!slots.extractable) {
        throw _notExtractable(key);
      }
      const visibility = slots.type;
      if (format === "jwk") {
        return _extra(
          "asym-key-export", { visibility }, "der", material.bytes).jwk;
      }
      if ((format === "spki" && visibility === "public") ||
          (format === "pkcs8" && visibility === "private")) {
        return _copyToArrayBuffer(material.bytes);
      }
    }
    if (!slots.extractable) throw _notExtractable(key);
    throw _notSupported("unsupported key export");
  }

  function _deriveBitsImpl(algorithm, baseKey, length) {
    _requireAlgorithm(algorithm, "DeriveKeyAlgorithm");
    const requested = _requestedAlgorithmName(algorithm);
    _requireCryptoKey("deriveBits", 2, baseKey);
    _checkIdlLongRange(length);
    _checkKeyUsage(baseKey, requested, "deriveBits");
    return _freshArrayBuffer(_deriveBits(algorithm, baseKey, length));
  }

  // deriveKey checks only its own `deriveKey` usage on the base key, not
  // `deriveBits` (the spec and workerd do not either); the derived key's
  // usages are checked by the import that builds it.
  function _deriveKeyImpl(algorithm, baseKey, derived, extractable, usages) {
    _requireAlgorithm(algorithm, "DeriveKeyAlgorithm");
    const requested = _requestedAlgorithmName(algorithm);
    _requireCryptoKey("deriveKey", 2, baseKey);
    _checkKeyUsage(baseKey, requested, "deriveKey");
    const name = _algorithmName(derived);
    // An HMAC key with no stated length defaults to its hash's block
    // size, which is what the spec's getKeyLength returns.
    const length = _checkIdlLongRange(derived?.length) ??
      (name === "AES-GCM" || name === "AES-CBC" || name === "AES-CTR"
        ? 256
        : name === "HMAC"
          ? (_hashName(derived?.hash) === "SHA-384" ||
              _hashName(derived?.hash) === "SHA-512" ? 1024 : 512)
          : null);
    const bits = _deriveBits(algorithm, baseKey, length);
    return _importKeyImpl("raw", bits, derived, extractable, usages);
  }

  const _HMAC_DEFAULT_BYTES = {
    __proto__: null,
    "SHA-1": 20,
    "SHA-256": 32,
    "SHA-384": 48,
    "SHA-512": 64,
  };
  // Asymmetric signing keys. `NODE-ED25519` is Cloudflare's pre-standard
  // spelling of Ed25519 and stays as the reported algorithm name, because
  // the caller matched on what it asked for.
  const _ASYM_GENERATE = {
    __proto__: null,
    "RSASSA-PKCS1-V1_5": "rsa",
    "RSA-OAEP": "rsa",
    "RSA-PSS": "rsa",
    "ED25519": "ed25519",
    "NODE-ED25519": "ed25519",
    "X25519": "x25519",
    "ECDSA": "ec",
    "ECDH": "ec",
  };

  function _generateKeyImpl(algorithm, extractable, usages) {
    _requireAlgorithm(algorithm, "GenerateKeyAlgorithm");
    const name = _algorithmName(algorithm);
    const requested = _requireUsages("generateKey", 3, usages);
    if (_has(_SECRET_KEY_ALGS, name)) {
      const keyUsages = _checkedUsages(name, "secret", requested, "generate");
      let byteLength;
      if (name === "HMAC") {
        const hash = _hashName(algorithm?.hash);
        const length = _checkIdlLongRange(algorithm?.length);
        byteLength = length ? _Number(length) / 8 : _HMAC_DEFAULT_BYTES[hash];
        if (!byteLength) throw _notSupported("unsupported HMAC hash: " + hash);
        // Random bytes straight from the host op: the global `crypto` is
        // guest-writable, and its getRandomValues would see the key.
        const raw = new _Uint8Array(byteLength);
        _randomValues(raw);
        return _makeKey(
          "secret",
          { name, hash: { name: hash }, length: _TypedArrayByteLength(raw) * 8 },
          extractable,
          keyUsages,
          _material(raw),
        );
      }
      byteLength = _Number(algorithm?.length || 256) / 8;
      if (byteLength !== 16 && byteLength !== 32) {
        throw new _DOMException("AES-GCM length must be 128 or 256", "OperationError");
      }
      const raw = new _Uint8Array(byteLength);
      _randomValues(raw);
      return _makeKey(
        "secret",
        { name, length: byteLength * 8 },
        extractable,
        keyUsages,
        _material(raw),
      );
    }
    const kind = _ASYM_GENERATE[name];
    if (kind !== undefined) {
      const split = _generateAsymmetricUsages(name, requested);
      const options = { type: kind };
      if (kind === "rsa") {
        // Only 3 and 65537 are legal exponents, and celld generates with
        // 65537. Rejecting the rest here is what stops a pathological
        // exponent reaching the prime search at all.
        const raw = algorithm?.publicExponent;
        const bytes = raw ? _toBuf(raw) : new _Uint8Array([1, 0, 1]);
        let exponent = 0;
        for (let i = 0; i < _TypedArrayLength(bytes); i++) {
          exponent = exponent * 256 + bytes[i];
        }
        if (exponent !== 3 && exponent !== 65537) {
          throw new _DOMException(
            `The "publicExponent" must be either 3 or 65537, but got ` +
              `${exponent}.`,
            "OperationError",
          );
        }
        if (exponent !== 65537) {
          throw _notSupported("publicExponent 3 is not implemented");
        }
        options.modulusLength = _Number(algorithm?.modulusLength ?? 2048);
        if (
          !_NumberIsInteger(options.modulusLength) ||
          options.modulusLength < 1024 ||
          options.modulusLength > 16384 ||
          options.modulusLength % 8 !== 0
        ) {
          throw _operationError(
            "RSA modulusLength must be a multiple of 8 from 1024 to 16384",
          );
        }
        const hash = _hashName(algorithm?.hash);
        if (name === "RSA-OAEP" && !_has(_RSA_OAEP_HASHES, hash)) {
          throw _notSupported("unsupported RSA-OAEP hash: " + hash);
        }
      }
      if (kind === "ec") {
        const curve = _canonicalEcCurve(algorithm?.namedCurve);
        if (curve === undefined)
          throw _notSupported("unsupported curve: " + algorithm?.namedCurve);
        options.namedCurve = curve;
      }
      const pair = _extra("asym-key-generate", options);
      // A dictionary per half, not one shared between them, so the two
      // keys' slots never alias.
      const half = (der, type, assigned) =>
        _makeKey(type,
          _keyAlgorithm(name, algorithm, pair.keyType, pair.details),
          type === "public" ? true : extractable,
          assigned,
          _material(_bytesFromArray(der), pair.keyType, pair.details));
      return {
        publicKey: half(pair.publicDer, "public", split.publicUsages),
        privateKey: half(pair.privateDer, "private", split.privateUsages),
      };
    }
    throw _notSupported(
      `Unrecognized key generation algorithm ` +
        `"${_requestedAlgorithmName(algorithm)}" requested.`);
  }

  // The ECDSA support celld has: P-256 with SHA-256.
  function _checkEcdsa(slots, algorithm) {
    if (_canonicalEcCurve(slots.algorithm?.namedCurve) !== "P-256") {
      throw _notSupported("ECDSA signatures support only P-256");
    }
    if (_hashName(algorithm?.hash) !== "SHA-256") {
      throw _notSupported("ECDSA P-256 supports only SHA-256");
    }
  }

  function _signImpl(algorithm, key, data) {
    _requireAlgorithm(algorithm, "SignAlgorithm");
    const requested = _requestedAlgorithmName(algorithm);
    _requireCryptoKey("sign", 2, key);
    const bytes = _toBuf(_requireBufferSource("sign", 3, data));
    const name = _algorithmName(algorithm);
    _checkKeyUsage(key, requested, "sign");
    const slots = _keySlots(key);
    const saltLength = name === "RSA-PSS"
      ? _rsaPssSaltLength(algorithm, slots, true)
      : 0;
    if (name === "HMAC") {
      const hash = _hashName(slots.algorithm?.hash);
      const sig = _hmacSign(hash, slots.material.bytes, bytes);
      if (!sig) throw _operationError("HMAC sign failed");
      return _freshArrayBuffer(sig);
    }
    const operation = _has(_ED25519_ALGS, name)
      ? "ed25519-sign"
      : name === "ECDSA"
        ? "p256-sign"
        : name === "RSASSA-PKCS1-V1_5"
          ? "rsa-pkcs1-sign"
          : name === "RSA-PSS"
            ? "rsa-pss-sign"
            : null;
    if (!operation) throw _notSupported("unsupported sign algorithm: " + name);
    if (name === "ECDSA") _checkEcdsa(slots, algorithm);
    const result = _extra(operation, {
      data: _dataArray(bytes),
      // RSA carries its hash on the key; the others ignore the field.
      hash: _hashName(slots.algorithm?.hash),
      saltLength,
    }, "key", slots.material.bytes);
    return _freshArrayBuffer(_bytesFromArray(result.bytes));
  }

  function _verifyImpl(algorithm, key, signature, data) {
    _requireAlgorithm(algorithm, "VerifyAlgorithm");
    const requested = _requestedAlgorithmName(algorithm);
    _requireCryptoKey("verify", 2, key);
    const signatureBytes = _toBuf(_requireBufferSource("verify", 3, signature));
    const dataBytes = _toBuf(_requireBufferSource("verify", 4, data));
    const name = _algorithmName(algorithm);
    _checkKeyUsage(key, requested, "verify");
    const slots = _keySlots(key);
    // RSA-PSS verification is bound to the salt length the caller names;
    // a signature whose salt differs must not verify.
    const saltLength = name === "RSA-PSS"
      ? _rsaPssSaltLength(algorithm, slots, false)
      : 0;
    if (name === "HMAC") {
      return _hmacVerify(
        _hashName(slots.algorithm?.hash),
        slots.material.bytes,
        signatureBytes,
        dataBytes,
      );
    }
    // Ed25519 signs through `ed25519-sign` above, so a key pair that can
    // be generated and signed with had no way to check its own signature
    // until this arm existed (denoland/celld#221). The host op is the one
    // node:crypto's `verify()` already calls.
    const operation = _has(_ED25519_ALGS, name)
      ? "ed25519-verify"
      : name === "ECDSA"
      ? "p256-verify"
      : name === "RSASSA-PKCS1-V1_5"
      ? "rsa-pkcs1-verify"
      : name === "RSA-PSS"
      ? "rsa-pss-verify"
      : null;
    if (!operation) {
      throw _notSupported("unsupported verify algorithm: " + name);
    }
    const material = slots.material.bytes;
    if (!material) throw _notSupported("verify needs an spki public key");
    if (name === "ECDSA") _checkEcdsa(slots, algorithm);
    return _extra(operation, {
      data: _dataArray(dataBytes),
      signature: _dataArray(signatureBytes),
      // ECDSA carries its hash on the call, RSASSA on the key.
      hash: _hashName(
        name === "ECDSA" ? algorithm?.hash : slots.algorithm?.hash,
      ),
      saltLength,
    }, "key", material).ok;
  }

  function _encryptImpl(algorithm, key, data) {
    _requireAlgorithm(algorithm, "EncryptAlgorithm");
    _requireCryptoKey("encrypt", 2, key);
    const bytes = _toBuf(_requireBufferSource("encrypt", 3, data));
    const requested = _requestedAlgorithmName(algorithm);
    const name = _algorithmName(algorithm);
    _checkKeyUsage(key, requested, "encrypt");
    if (_has(_AES_MODES, name)) _aesValidate(name, algorithm, true);
    return _freshArrayBuffer(_encrypt(algorithm, key, bytes));
  }

  function _decryptImpl(algorithm, key, data) {
    _requireAlgorithm(algorithm, "DecryptAlgorithm");
    _requireCryptoKey("decrypt", 2, key);
    const bytes = _toBuf(_requireBufferSource("decrypt", 3, data));
    const requested = _requestedAlgorithmName(algorithm);
    const name = _algorithmName(algorithm);
    _checkKeyUsage(key, requested, "decrypt");
    if (_has(_AES_MODES, name)) _aesValidate(name, algorithm, false);
    return _freshArrayBuffer(_decrypt(algorithm, key, bytes));
  }

  // wrapKey and unwrapKey compose the primitives exactly the way the
  // spec defines them: export + encrypt, and decrypt + import. A
  // jwk-format key crosses as its JSON bytes. Each checks its own usage
  // (`wrapKey`, `unwrapKey`) on the wrapping key, not `encrypt`/`decrypt`;
  // the export refuses a non-extractable key and the import checks the
  // unwrapped key's usages. Both use this module's export and import, never
  // the (replaceable) `SubtleCrypto.prototype` methods.
  function _wrapKeyImpl(format, key, wrappingKey, wrapAlgorithm) {
    _requireAlgorithm(wrapAlgorithm, "EncryptAlgorithm");
    _requireCryptoKey("wrapKey", 2, key);
    _requireCryptoKey("wrapKey", 3, wrappingKey);
    const requested = _requestedAlgorithmName(wrapAlgorithm);
    const name = _algorithmName(wrapAlgorithm);
    _checkKeyUsage(wrappingKey, requested, "wrapKey");
    if (_has(_AES_MODES, name)) _aesValidate(name, wrapAlgorithm, true);
    const exported = _exportKeyImpl(format, key);
    const raw = format === "jwk"
      ? _TextEncoderPrototypeEncode(new _TextEncoder(), _JSONStringify(exported))
      : _toBuf(exported);
    return _freshArrayBuffer(_encrypt(wrapAlgorithm, wrappingKey, raw));
  }

  function _unwrapKeyImpl(
    format, wrapped, unwrappingKey, unwrapAlgorithm,
    algorithm, extractable, usages,
  ) {
    _requireAlgorithm(unwrapAlgorithm, "DecryptAlgorithm");
    const wrappedBytes = _toBuf(_requireBufferSource("unwrapKey", 2, wrapped));
    _requireCryptoKey("unwrapKey", 3, unwrappingKey);
    const requested = _requestedAlgorithmName(unwrapAlgorithm);
    const name = _algorithmName(unwrapAlgorithm);
    _checkKeyUsage(unwrappingKey, requested, "unwrapKey");
    if (_has(_AES_MODES, name)) _aesValidate(name, unwrapAlgorithm, false);
    const raw = _decrypt(unwrapAlgorithm, unwrappingKey, wrappedBytes);
    const keyData = format === "jwk" ? _parseWrappedJwk(raw) : raw;
    return _importKeyImpl(format, keyData, algorithm, extractable, usages);
  }

  // workerd checks a method's receiver before anything else and throws
  // synchronously; every other error is a rejection.
  const _ILLEGAL_INVOCATION =
    "Illegal invocation: function called with incorrect `this` reference. " +
    "See https://developers.cloudflare.com/workers/observability/errors/" +
    "#illegal-invocation-errors for details.";
  const _SUBTLE_CONSTRUCTION = _Symbol("SubtleCrypto construction");
  let subtle;

  function _checkSubtle(receiver) {
    if (receiver !== subtle || subtle === undefined) {
      throw new _TypeError(_ILLEGAL_INVOCATION);
    }
  }

  class SubtleCrypto {
    constructor(token) {
      if (token !== _SUBTLE_CONSTRUCTION) {
        throw new _TypeError("Illegal constructor");
      }
    }

    get [Symbol.toStringTag]() { return "SubtleCrypto"; }

    digest(algorithm, data) {
      _checkSubtle(this);
      const argumentCount = arguments.length;
      return (async () => _digestImpl(argumentCount, algorithm, data))();
    }

    importKey(format, keyData, algorithm, extractable, usages) {
      _checkSubtle(this);
      return (async () =>
        _importKeyImpl(format, keyData, algorithm, extractable, usages))();
    }

    exportKey(format, key) {
      _checkSubtle(this);
      return (async () => _exportKeyImpl(format, key))();
    }

    // Cloudflare's extension, not Web Crypto: a constant-time compare for
    // signatures and MACs, where `===` on a decoded string leaks by timing.
    // Equal lengths are required, so this cannot be used to probe length.
    timingSafeEqual(a, b) {
      _checkSubtle(this);
      const left = _toBuf(a), right = _toBuf(b);
      if (_TypedArrayByteLength(left) !== _TypedArrayByteLength(right)) {
        throw new _TypeError(
          "Input buffers must have the same byte length.");
      }
      return _timingSafeEqual(left, right);
    }

    deriveBits(algorithm, baseKey, length) {
      _checkSubtle(this);
      return (async () => _deriveBitsImpl(algorithm, baseKey, length))();
    }

    deriveKey(algorithm, baseKey, derived, extractable, usages) {
      _checkSubtle(this);
      return (async () =>
        _deriveKeyImpl(algorithm, baseKey, derived, extractable, usages))();
    }

    generateKey(algorithm, extractable, usages) {
      _checkSubtle(this);
      return (async () => _generateKeyImpl(algorithm, extractable, usages))();
    }

    sign(algorithm, key, data) {
      _checkSubtle(this);
      return (async () => _signImpl(algorithm, key, data))();
    }

    verify(algorithm, key, signature, data) {
      _checkSubtle(this);
      return (async () => _verifyImpl(algorithm, key, signature, data))();
    }

    encrypt(algorithm, key, data) {
      _checkSubtle(this);
      return (async () => _encryptImpl(algorithm, key, data))();
    }

    wrapKey(format, key, wrappingKey, wrapAlgorithm) {
      _checkSubtle(this);
      return (async () =>
        _wrapKeyImpl(format, key, wrappingKey, wrapAlgorithm))();
    }

    unwrapKey(
      format, wrapped, unwrappingKey, unwrapAlgorithm,
      algorithm, extractable, usages,
    ) {
      _checkSubtle(this);
      return (async () => _unwrapKeyImpl(
        format, wrapped, unwrappingKey, unwrapAlgorithm,
        algorithm, extractable, usages))();
    }

    decrypt(algorithm, key, data) {
      _checkSubtle(this);
      return (async () => _decryptImpl(algorithm, key, data))();
    }
  }

  subtle = new SubtleCrypto(_SUBTLE_CONSTRUCTION);
  const crypto = {
    getRandomValues(array) {
      // Web IDL brand check, observable via node:crypto's webcrypto alias.
      if (this !== crypto) throw new TypeError("Illegal invocation");
      if (!(array instanceof ArrayBuffer) && !ArrayBuffer.isView(array)) {
        throw new TypeError(
          "Failed to execute 'getRandomValues' on 'Crypto': parameter 1 is " +
            "not of type 'ArrayBufferView'.",
        );
      }
      if (
        !(array instanceof Int8Array) &&
        !(array instanceof Uint8Array) &&
        !(array instanceof Uint8ClampedArray) &&
        !(array instanceof Int16Array) &&
        !(array instanceof Uint16Array) &&
        !(array instanceof Int32Array) &&
        !(array instanceof Uint32Array) &&
        !(array instanceof BigInt64Array) &&
        !(array instanceof BigUint64Array)
      ) {
        throw new DOMException(
          "ArrayBufferView argument to getRandomValues() must be an " +
            "integer-typed view.",
          "TypeMismatchError",
        );
      }
      if (array.byteLength > 65536) {
        throw new DOMException(
          "getRandomValues() only accepts buffers of size <= 64K but " +
            `provided ${array.byteLength} bytes.`,
          "QuotaExceededError",
        );
      }
      _randomValues(array);
      return array;
    },

    randomUUID() {
      const bytes = new Uint8Array(16);
      _randomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const h = (index) => bytes[index].toString(16).padStart(2, "0");
      return h(0) + h(1) + h(2) + h(3) + "-" +
        h(4) + h(5) + "-" + h(6) + h(7) + "-" +
        h(8) + h(9) + "-" + h(10) + h(11) +
        h(12) + h(13) + h(14) + h(15);
    },

    subtle,
    get [Symbol.toStringTag]() { return "Crypto"; },
  };

  // Cloudflare's DigestStream: a WritableStream that hashes what is written
  // to it and resolves `digest` when the stream closes. Not Web Crypto, and
  // the reason a Worker can hash a body it never has to hold whole -- though
  // celld buffers here, as its Hash already does.
  class DigestStream extends WritableStream {
    constructor(algorithm) {
      const name = _algorithmName(algorithm);
      // DigestStream takes the CRC checksums too; `subtle.digest` does not.
      if (!_DIGEST_ALGS.has(name) && !_CRC_ALGS.has(name)) {
        throw _notSupported("unsupported digest algorithm: " + name);
      }
      const state = { chunks: [], written: 0, resolve: null, reject: null };
      const digest = new Promise((resolve, reject) => {
        state.resolve = resolve;
        state.reject = reject;
      });
      super({
        write(chunk) {
          // A string is written as its UTF-8 bytes, as workerd does; every
          // other chunk must already be binary.
          if (typeof chunk !== "string" && !ArrayBuffer.isView(chunk) &&
              !(chunk instanceof ArrayBuffer)) {
            throw new TypeError(
              "DigestStream is a byte stream but received an object of " +
              "non-ArrayBuffer/ArrayBufferView/string type on its " +
              "writable side.");
          }
          const bytes = typeof chunk === "string"
            ? new TextEncoder().encode(chunk)
            : _toBuf(chunk);
          state.chunks.push(bytes);
          state.written += bytes.byteLength;
        },
        close() {
          const joined = new Uint8Array(state.written);
          let offset = 0;
          for (const chunk of state.chunks) {
            joined.set(chunk, offset);
            offset += chunk.byteLength;
          }
          state.chunks.length = 0;
          const out = _digest(name, joined);
          state.resolve(
            out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
        },
        abort(reason) {
          state.chunks.length = 0;
          state.reject(reason);
        },
      });
      // A stream that is written to and never closed is legal, and so is one
      // that is disposed. Neither should raise an unhandled rejection just
      // because nobody awaited `digest`.
      digest.catch(() => {});
      Object.defineProperties(this, {
        digest: { value: digest, enumerable: true },
        bytesWritten: { get: () => BigInt(state.written), enumerable: true },
      });
      this.__celldDigestState = state;
    }
    get [Symbol.toStringTag]() { return "DigestStream"; }
    [Symbol.dispose]() {
      const state = this.__celldDigestState;
      if (state.disposed) return; // disposing twice is a no-op
      state.disposed = true;
      state.chunks.length = 0;
      const error = new Error("The DigestStream was disposed.");
      state.reject(error);
      // Error the stream itself, so a later write() rejects with the same
      // reason rather than succeeding into a digest nobody will resolve.
      this.abort(error).catch(() => {});
    }
  }

  crypto.DigestStream = DigestStream;
  globalThis.DigestStream = DigestStream;
  globalThis.CryptoKey = CryptoKey;
  globalThis.SubtleCrypto = SubtleCrypto;
  globalThis.crypto = crypto;
  // `node_crypto.js` hands a parsed key to Web Crypto through
  // `KeyObject.toCryptoKey()`, so it reports the same dictionary. It built
  // a second one by hand, which drifted: it named every EC curve P-256 and
  // left the exponent off an RSA key. The loop below hides this name, and
  // the module is lazy, so it always resolves after this script runs.
  __celld.$$keyAlgorithm = _keyAlgorithm;
  __celld.$$canonicalEcCurve = _canonicalEcCurve;
  // node:crypto constructs and reads keys through these; guest modules cannot
  // reach `__celld`, and the slots never leave it. node:crypto is a lazy
  // module that can load after guest code ran, so it takes the built-ins it
  // needs for key paths from here, captured at bootstrap, rather than from
  // the globals at load time.
  __celld.$$makeCryptoKey = _makeKey;
  __celld.$$cryptoKeyMaterial = (key) =>
    _WeakMapPrototypeGet(_KEY_SLOTS, key)?.material;
  __celld.$$cryptoKeySlots = (key) => _WeakMapPrototypeGet(_KEY_SLOTS, key);
  __celld.$$cryptoInternals = _ObjectFreeze({
    __proto__: null,
    material: _material,
    operation: _extra,
    bytesFromArray: _bytesFromArray,
    copyBytes: _copyBytes,
    viewOf: _viewOf,
    byteLength: _TypedArrayByteLength,
    WeakMap: _WeakMap,
    weakMapGet: _WeakMapPrototypeGet,
    weakMapSet: _WeakMapPrototypeSet,
    arrayIncludes: _ArrayPrototypeIncludes,
    arrayPush: _ArrayPrototypePush,
    DOMException: _DOMException,
  });
})();
