/**
 * Input-shape helpers shared by the signer backends.
 *
 * EIP-712 payloads arrive in the full dApp wire shape (EIP712Domain in
 * types); ethers' hashing helpers and the identity core want the domain
 * type stripped (`withoutDomainType`, `toCoreTypedData`), so every backend
 * signs the same canonical bytes.
 */

const { Transaction } = require('ethers');

const { isHexMessage, HEX_MESSAGE } = require('../../shared/personal-message');

/**
 * 0x-hex dApp messages are signatures over the bytes, not the hex text.
 * Buffer.from(hex, 'hex') truncates at the first invalid nibble, so malformed
 * hex is refused here: the bytes the user approves must be the bytes signed.
 * Empty messages are refused by the signer wrapper.
 */
function normalizeMessage(message) {
  if (isHexMessage(message) && !HEX_MESSAGE.test(message)) {
    throw new Error('Invalid hex message: expected 0x followed by an even number of hex digits');
  }
  if (isHexMessage(message)) {
    return Buffer.from(message.slice(2), 'hex');
  }
  return message;
}

/** dApps send typed data either as an object or a JSON string. */
function normalizeTypedData(typedData) {
  return typeof typedData === 'string' ? JSON.parse(typedData) : typedData;
}

/** Types with EIP712Domain stripped, as ethers' hashing helpers expect. */
function withoutDomainType(types) {
  const stripped = { ...types };
  delete stripped.EIP712Domain;
  return stripped;
}

/**
 * A typed-data value as JSON for the identity core: BigInts become decimal
 * strings (x402 passes them), byte arrays become hex, undefined fields are
 * dropped (as JSON would).
 */
function toCoreValue(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return '0x' + Buffer.from(value).toString('hex');
  if (Array.isArray(value)) return value.map(toCoreValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      // defineProperty, not assignment: a field named __proto__ is data.
      if (item !== undefined) {
        Object.defineProperty(out, key, {
          value: toCoreValue(item),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }
  return value;
}

// ethers' TypedDataEncoder walks a shared subtype once per path to it, so a
// diamond-shaped type graph costs it exponential time; the Ledger and phone
// backends run it on dApp input. This bound is far above any real payload.
const MAX_TYPE_PATHS = 10000;
// The identity core's own caps (freedom-core design 0002), checked first so
// the scan below is bounded even when a structured clone shares one field
// array between many types.
const MAX_TYPES = 256;
const MAX_FIELDS = 1024;

/**
 * Refuses a type graph ethers would take too long to walk: counts, in linear
 * time, the paths its dependency walk would visit from every type.
 * @param {object} types
 */
function assertBoundedTypeGraph(types) {
  if (!types || typeof types !== 'object') return;
  // EIP712Domain is stripped by every backend (withoutDomainType), so it
  // counts toward nothing here either.
  const names = Object.keys(types).filter((name) => name !== 'EIP712Domain');
  if (names.length > MAX_TYPES) throw new Error('Typed data has too many types');
  let fields = 0;
  for (const name of names) {
    // Counted per type, so an array shared between types counts each time.
    if (Array.isArray(types[name])) fields += types[name].length;
    if (fields > MAX_FIELDS) throw new Error('Typed data has too many fields');
  }
  const children = new Map(names.map((name) => [name, new Set()]));
  for (const name of names) {
    for (const field of Array.isArray(types[name]) ? types[name] : []) {
      // This runs on dApp input, so it must stay linear: no coercion (an
      // array's toString rebuilds nested text), and indexOf, not a regex.
      const type = field?.type;
      if (typeof type !== 'string') {
        throw new Error('Typed data field types must be strings');
      }
      const bracket = type.indexOf('[');
      const base = bracket === -1 ? type : type.slice(0, bracket);
      if (base !== name && children.has(base)) children.get(name).add(base);
    }
  }
  const paths = new Map();
  const visiting = new Set();
  const pathsFrom = (name) => {
    if (paths.has(name)) return paths.get(name);
    // A cycle: ethers refuses it; let it say so.
    if (visiting.has(name)) return 1;
    visiting.add(name);
    let total = 1;
    for (const child of children.get(name)) {
      total += pathsFrom(child);
      if (total > MAX_TYPE_PATHS) break;
    }
    visiting.delete(name);
    paths.set(name, total);
    return total;
  };
  for (const name of names) {
    if (pathsFrom(name) > MAX_TYPE_PATHS) {
      throw new Error('Typed data has too many nested types');
    }
  }
}

/**
 * The core's `typed_data` (freedom-core design 0002): the domain (absent
 * means empty, as in ethers), the types without EIP712Domain, the message.
 * primaryType isn't in it: the dApp's goes beside it as `primary_type`
 * (`typedDataViewOptions`) and names the type the core signs.
 */
function toCoreTypedData(typedData) {
  return {
    domain: toCoreValue(typedData.domain || {}),
    types: toCoreValue(withoutDomainType(typedData.types)),
    message: toCoreValue(typedData.message),
  };
}

/**
 * What the core is told beside a dApp's typed data for its view
 * (freedom-core design 0002, #88): the dApp's `primaryType` exactly as it
 * came, whatever its JSON type, when it sent one, and the dApp's active
 * chain. The chain changes nothing signed; a named `primaryType` is the
 * type signed, and one that isn't a string naming a type of the request is
 * refused (cored 0.40.0, `namedTypes`).
 *
 * @param {object} typedData - normalized (normalizeTypedData)
 * @param {number} [chainId]
 */
function typedDataViewOptions(typedData, chainId) {
  const options = {};
  if (typedData && Object.prototype.hasOwnProperty.call(typedData, 'primaryType')) {
    options.primaryType = typedData.primaryType;
  }
  if (Number.isSafeInteger(chainId) && chainId >= 0) {
    options.chainId = chainId;
  }
  return options;
}

/**
 * The types the core hashes, shows and sends a device for typed data whose
 * request names `primaryType` (freedom-core design 0002, "The named
 * primary type", deviation `named-primary`, MetaMask's rule; cored
 * 0.40.0): that type and every type it reaches, in the request's order, of
 * which it is then the single root, so ethers infers it. A type it doesn't
 * reach plays no part. `types` as they are when none is named
 * (`undefined`): ethers' rule, the single root. Throws, as the core
 * refuses it, for a name that isn't a string naming one of `types`.
 *
 * @param {object} types - without EIP712Domain (`withoutDomainType`)
 * @param {unknown} primaryType - the request's, `undefined` when it names none
 * @returns {object}
 */
function namedTypes(types, primaryType) {
  if (primaryType === undefined) return types;
  const own = (name) => Object.prototype.hasOwnProperty.call(types, name);
  if (typeof primaryType !== 'string' || primaryType === 'EIP712Domain' || !own(primaryType)) {
    throw new Error('Typed data names a primary type it does not define');
  }
  // Breadth first, each type once; linear on dApp input, so indexOf and no
  // regex (as assertBoundedTypeGraph).
  const reached = [primaryType];
  const seen = new Set(reached);
  for (let i = 0; i < reached.length; i += 1) {
    const fields = types[reached[i]];
    for (const field of Array.isArray(fields) ? fields : []) {
      const type = field?.type;
      if (typeof type !== 'string') continue;
      const bracket = type.indexOf('[');
      const base = bracket === -1 ? type : type.slice(0, bracket);
      if (own(base) && !seen.has(base)) {
        seen.add(base);
        reached.push(base);
      }
    }
  }
  return Object.fromEntries(
    Object.keys(types)
      .filter((name) => seen.has(name))
      .map((name) => [name, types[name]])
  );
}

/**
 * The view's reports the approval screen warns about (#88): a domain
 * chainId that differs from the dApp's chain or is absent. A warned request
 * always shows its prompt, even under signing auto-approve. `unknown` is
 * never a match, and never warned about. `named_type` warns about nothing:
 * a named primaryType is the type signed, or refused, so the core's view
 * says `match` or `unknown`, never `mismatch` (cored 0.40.0, deviation
 * `named-primary`; fc-evm eip712.rs `write_reports`).
 *
 * @param {{chain?: string}} view
 * @returns {string[]} of 'chain-mismatch', 'chain-absent'
 */
function typedDataWarnings(view) {
  const warnings = [];
  if (view?.chain === 'mismatch') warnings.push('chain-mismatch');
  if (view?.chain === 'absent') warnings.push('chain-absent');
  return warnings;
}

/**
 * The core's `tx` for `sign.transaction`, read through ethers' own
 * Transaction so the request means exactly what Wallet.signTransaction
 * would have signed (type inference, defaults, validation). Returns the
 * ethers transaction too, to check the core's result against.
 */
function toCoreTransaction(request) {
  const { from, ...fields } = request;
  const unsigned = Transaction.from(fields);
  // Throws where ethers would refuse to serialize.
  void unsigned.unsignedSerialized;
  const type = unsigned.inferType();
  if (type !== 0 && type !== 2) throw new Error(`Unsupported transaction type ${type}`);
  if (unsigned.chainId === 0n) throw new Error('Transaction chainId is required');
  if (unsigned.accessList?.length) throw new Error('Access lists are not supported');
  const tx = {
    type,
    chain_id: unsigned.chainId.toString(),
    nonce: String(unsigned.nonce),
    gas_limit: unsigned.gasLimit.toString(),
    to: unsigned.to,
    value: unsigned.value.toString(),
    data: unsigned.data,
  };
  if (type === 0) {
    tx.gas_price = (unsigned.gasPrice ?? 0n).toString();
  } else {
    tx.max_fee_per_gas = (unsigned.maxFeePerGas ?? 0n).toString();
    tx.max_priority_fee_per_gas = (unsigned.maxPriorityFeePerGas ?? 0n).toString();
  }
  return { tx, unsigned, from };
}

/**
 * Build a transaction object, as main builds every send it signs
 * (transaction-service.js): EIP-1559 when both its fees are named, legacy
 * with a gas price. A confirmation binds a send built the same way
 * (signing-confirmation.js), so what was confirmed is what is signed.
 * @param {Object} params - Transaction parameters
 * @returns {Object} Unsigned transaction
 */
function buildTransaction({
  to,
  value,
  data,
  gasLimit,
  maxFeePerGas,
  maxPriorityFeePerGas,
  gasPrice,
  nonce,
  chainId,
}) {
  const tx = {
    to,
    value: value || '0',
    gasLimit,
    chainId,
  };

  if (data) {
    tx.data = data;
  }

  if (nonce !== undefined) {
    tx.nonce = nonce;
  }

  // EIP-1559 or legacy
  if (maxFeePerGas != null && maxPriorityFeePerGas != null) {
    if (BigInt(maxPriorityFeePerGas) > BigInt(maxFeePerGas)) {
      throw new Error('Invalid transaction fees: priority fee exceeds maximum fee');
    }
    tx.maxFeePerGas = maxFeePerGas;
    tx.maxPriorityFeePerGas = maxPriorityFeePerGas;
    tx.type = 2; // EIP-1559
  } else if (gasPrice) {
    tx.gasPrice = gasPrice;
    tx.type = 0; // Legacy
  }

  return tx;
}

/** EIP-191 personal messages sign over bytes; utf8-encode plain strings. */
function messageToBytes(message) {
  return Buffer.isBuffer(message) ? message : Buffer.from(String(message), 'utf8');
}

/**
 * A raw 32-byte value: its EIP-191 signature is exactly a Swarm feed
 * update's, a single-owner chunk signature (freedom-core design 0002,
 * "Accounts as feed owners", #89).
 */
const RAW_HASH_LENGTH = 32;

/**
 * Whether a dApp's personal_sign of `message` signs exactly 32 bytes, as
 * main normalizes it: 0x hex decoded, anything else as UTF-8, so a 64-digit
 * hex string and a 32-byte text both count. Such a request always shows its
 * prompt, with a warning, even under signing auto-approve (#89). A message
 * that isn't a string counts too: what each backend would sign from it
 * can't be told here. Malformed hex doesn't: signing refuses it anyway.
 */
function signsRawHash(message) {
  if (typeof message !== 'string') return true;
  let normalized;
  try {
    normalized = normalizeMessage(message);
  } catch {
    return false;
  }
  return messageToBytes(normalized).length === RAW_HASH_LENGTH;
}

module.exports = {
  normalizeMessage,
  normalizeTypedData,
  withoutDomainType,
  toCoreTypedData,
  toCoreTransaction,
  buildTransaction,
  assertBoundedTypeGraph,
  messageToBytes,
  signsRawHash,
  RAW_HASH_LENGTH,
  typedDataViewOptions,
  typedDataWarnings,
  namedTypes,
};
