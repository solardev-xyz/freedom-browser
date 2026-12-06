/**
 * MetaMask's test dApp's "Sign Typed Data V4" request
 * (https://metamask.github.io/test-dapp/; MetaMask/test-dapp 017a9f6b,
 * `src/components/signatures/signTypedDataV4-sign.js`), whose `Group` its
 * `primaryType`, `Mail`, doesn't reach. The user's field report on the
 * integration build (2026-12-06, a Ledger Stax): the core refused it,
 * "ambiguous primary types or unused types", until cored 0.40.0 hashed the
 * named type's tree (freedom-core #622, design 0002's named primary type).
 *
 * `testDappV4Text(chainId)` is the dApp's `JSON.stringify(msgParams)` byte
 * for byte, the text a page sends as `eth_signTypedData_v4`'s second param
 * (976 bytes on chain 1), as fc-evm's
 * `the_metamask_test_dapp_v4_hashes_as_eth_sig_util` holds it.
 * `ETH_SIG_UTIL_V4` is `@metamask/eth-sig-util` 10.0.1's
 * `TypedDataUtils.eip712Hash(JSON.parse(text), "V4")` for it, by chain, as
 * #622's body records them (and the vector `named-metamask-test-dapp-v4`'s
 * `core.hash` on chain 1).
 */

function testDappV4Text(chainId) {
  return (
    `{"domain":{"chainId":"${chainId}","name":"Ether Mail","verifyingContract":"0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC","version":"1"},` +
    '"message":{"contents":"Hello, Bob!","from":{"name":"Cow","wallets":["0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826","0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF"]},' +
    '"to":[{"name":"Bob","wallets":["0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB","0xB0BdaBea57B0BDABeA57b0bdABEA57b0BDabEa57","0xB0B0b0b0b0b0B000000000000000000000000000"]}],"attachment":"0x"},' +
    '"primaryType":"Mail",' +
    '"types":{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],' +
    '"Group":[{"name":"name","type":"string"},{"name":"members","type":"Person[]"}],' +
    '"Mail":[{"name":"from","type":"Person"},{"name":"to","type":"Person[]"},{"name":"contents","type":"string"},{"name":"attachment","type":"bytes"}],' +
    '"Person":[{"name":"name","type":"string"},{"name":"wallets","type":"address[]"}]}}'
  );
}

const ETH_SIG_UTIL_V4 = Object.freeze({
  1: '0x37524b6d85cc097f8918e1782290ed31bf1939302ec96e054bdfba7abefb1427',
  11155111: '0x883b2315149383b36affdb25883e98f1d53970d5c41b0952d17a111db537e6ec',
});

module.exports = { testDappV4Text, ETH_SIG_UTIL_V4 };
