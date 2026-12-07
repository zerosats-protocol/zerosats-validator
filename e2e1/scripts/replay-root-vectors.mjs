export const M1_STATE_ROOTS = Object.freeze({
  v1: "e8db2eb2c03ef02301a67b81a62896c3bf74f330e502d61a20ef506a4a7cf4dd",
  v2: "13bb8844ccc907de9b44427c37a0c93f6b1215a3b67444e1468e9f3ddb417e7a",
});

// Archive: M1 closeout-e, M3 v9, M3 v10 and the first M4 one-fifth chain were generated under pre-08d rules.
// Their roots and counts remain for archival reference only; no check replays these chains.
export const M3_STATE_ROOTS = Object.freeze({
  v1Historical: "cef784950e32ab71481c66413fea68279c98adc0ea06bba192ef60701f2c4aa6",
  v1OnV2Chain: "36852be6809c056917aa796523f695a4b1b7d8697f17db0653791f3a7aed9fd5",
  v2: "c4aa1a29f0a157882e35ce28303ade899ada942707dc788aee822e5decb1b076",
  v1PerHeightHash: "62d1b7b82d9ff97441e4ee4d9317eff165148509b764d924536f2389dcf6af86",
  sampledRootsHash: "24f18bff691d566f92c5dadfd3c873ee67c71f0d594c5229e5a1d74666970c87",
  firstDigestDivergence: Object.freeze({
    stakeTxid: "2318d574db57587687a2e52b6cbc09bbe510f8e207e2d42f1cfadab26fea0bee",
    height: 744,
    reportedRoot: "47eae3fe984d741726066cd45b0ce8f856ac8a932fe53f905886c88c9d8d7b8c",
    computedRoot: "3b8ce82772f2299d237e5f38d36e0f292e7262ddf9029031aedb4ffe5be4e4e0",
  }),
  deviantStakeTxids: Object.freeze([
    "1f35a3319bee51d234636c5fd737982fbee2ce01f52120706f1c761d5c5d0ec6",
    "84f9f96cc6acd5e39b63cb816ca13f9582feb4fd464db0f3d8c5bae398323014",
  ]),
});

export const M3_V10_STATE_ROOTS = Object.freeze({
  // Historical: these exact roots were generated under the pre-08d rules. Keep as archive metadata;
  // current replay checks must use the regenerated M3 v11 chain.
  v1OnV2Chain: "e25ffad02edf1f1d9309195a7c318c077bdbd5925d76700b8f0bf6227543ca7b",
  v2: "882413ff0d06c0f2caa9316ce8b18caf9358a499bc71a36bbadb0f4feb989303",
  v1PerHeightHash: "ac5e76dccfcd09c1c1d768db674793d78483f583469b3e4738ce1cad0554cfd3",
  sampledRootsHash: "6a2e2f231ccf466d852b63b3471486b0597b189ce012dceedf94c721c214d4d5",
  perHeightV2RootsHash: "9da7622ffe0063bfbf873284d0f88d1abed3154a3e2e32313dcfbf9b98f45124",
  firstDigestDivergence: Object.freeze({
    stakeTxid: "69bcd7b03c778546612786f979a4d69356f705b89cee1674dcefcaec01412820",
    height: 929,
    reportedRoot: "d372453aec4d860ff3b64d4e4501b44be8016149391f168683982fc1d096fccb",
    computedRoot: "5fac5512cf48bc1b784685b6444dc5490c6c906ca6a05391fdd36a7fb5e7a205",
  }),
  deviantStakeTxids: Object.freeze([
    "289c5b2ae659cfa6a23ff269eda691fdafc25fc844dfd015cf3897fa9dd9c0e7",
    "9f12758ad4adc83ea486627626ae6098d4bdcaafa0e835720b27379bbf0dfb84",
  ]),
});

// Historical: these exact roots were generated under the pre-08d rules. Keep as archive metadata;
// current replay checks must use the regenerated M4 one-fifth v2 chain.
export const M4_ONE_FIFTH_STATE_ROOTS = Object.freeze({
  v1OnV2Chain: "041abfc3eebe0f75dc3e4374c8eaf34bcd25014fa762fb11b48502f01e6c72c1",
  v2: "9e04267234c07789a5b590425654c4d93d654d1e603905dcbfa922fae7c103be",
  v1PerHeightHash: "65d44a1d34a3bfb21236d968017fcdded2417050032954b7c437b55ce0fdcc82",
  sampledRootsHash: "ed9a20278d1061c62c4c160f9394a68cd2312dfd3d687643d30a8d5f88867ed8",
  perHeightV2RootsHash: "03b20d1cb186e4a298d3dfa9d2c7a958033b9d14e9e335ee5944a366d2e3ee91",
  firstDigestDivergence: Object.freeze({
    stakeTxid: "cfe8f566b69c95b603563f1dd2d9a0eb04fa969e73d785c13688efda1ae12ada",
    height: 1914,
    reportedRoot: "5c42f64b36039fe8eb2250f5caf78aaf96d15fdfc0319bd9f56956c6deda2b6e",
    computedRoot: "6ba04630b0aa9cfbf713841c74e1585f12a4819df61e9c77868a97c28f6795d0",
  }),
  deviantStakeTxids: Object.freeze([
    "21d12999cf6d137e7d2c301d9d935843a79e54c38da47f436312074fcd4e9bb0",
    "588948abb38c74b21014b381dc37597674d6f36f7575904ad913481e85cb3745",
  ]),
});

// Chat holder snapshots (depth-32 trees) of the M3 strict mini-chain v10 (chat-01). All 107 notes and 56 spends
// happen before block 1007, so the five epoch snapshots share one note root and one nullifier root.
const M3_V10_CHAT_NOTE_ROOT = "20731859357399914564729819460159872895861967711974155798393947346310308952514";
const M3_V10_CHAT_NULLIFIER_ROOT = "11796295615022360210985162854773303373808666691443672980385692515512178872711";
export const M3_V10_CHAT_SNAPSHOTS = Object.freeze(
  [1, 2, 3, 4, 5].map((epoch) =>
    Object.freeze({
      epoch,
      height: epoch * 1008 - 1,
      root: M3_V10_CHAT_NOTE_ROOT,
      leafCount: 100,
      nfRoot: M3_V10_CHAT_NULLIFIER_ROOT,
      nfCount: 52,
    }),
  ),
);

// The chains regenerated after 08c-08f, 08h, 08w and V2 (2026-11-02), replayed by check:replay-roots.
export const M3_V14_STATE_ROOTS = Object.freeze({
  v1OnV2Chain: "1a73eebc904ad40b4a4a74871885c9ac357e2896c24e8f75cf97b40bb5a2b187",
  v2: "3ed8290fd0b628af51ca476b2e8218fb1ccc9d2bd0bd4ae14a5b7e6fa22aabc7",
  v1PerHeightHash: "aafc6214163a3ec3075691b04b504b4fb8b8cf7a4265114525b1d5a9caf34bc1",
  sampledRootsHash: "13546d1fa944fcd378e24eb349651c1fd7dbc9db81a71a55d291ab8a7d8fa13c",
  perHeightV2RootsHash: "b91476c57e89025153133325c905dfc3a2fa24cfb84ade17ca1e81bfc79f69c6",
  // The step-2c DEVIANT DIGEST test node: it reports a wrong root on purpose.
  firstDigestDivergence: Object.freeze({
    stakeTxid: "4248abe1367ddeb26ae17f0f14a1015f0c82a26481c5f80e10d832303099a3a7",
    height: 2304,
    reportedRoot: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    computedRoot: "e83d51bd8fc9bf88aa0e412a074f0986cba7cf4c8513e2f492d1fd5a7e74f89d",
  }),
  deviantStakeTxids: Object.freeze(["4248abe1367ddeb26ae17f0f14a1015f0c82a26481c5f80e10d832303099a3a7"]),
});

export const M4_V16_STATE_ROOTS = Object.freeze({
  v1OnV2Chain: "ce7c52f3fb090174a170c789705c7786745aeb4d4d71ff4842877a45ac8ead84",
  v2: "faeab97789f26613cacaf3e19a73edaf835861d50caada16183c27f3d5e69dc6",
  v1PerHeightHash: "4419e8761db5617863cce0ca03071a1ff68556a505dece485ba988f1019c438b",
  sampledRootsHash: "e72ec38ed0215a17579c2dd7e51c392e9385663b1e403b0da9a96dd0e1ee0dc7",
  perHeightV2RootsHash: "f4870f3b9ed6fac517eddb139e0cd1491a07a54e43208035465846c828a39622",
  firstDigestDivergence: null,
  deviantStakeTxids: Object.freeze([]),
});

// Current regenerated chains: M3 v21 and M4 v28 (second signet reset rules, 2026-11-12).
// Earlier chain roots (M3 v19f/v20, M4 v26/v27) are recorded in docs/REGEN-CHAINS.md.
export const M3_V21_STATE_ROOTS = Object.freeze({
  v1OnV2Chain: "d48b6a7068341824ad9b96f53fdf37486a066831c86bd25d79639591ef1aed13",
  v2: "b8c6f8364a621baff658f91fc921c69577d18bc25c1aee9444545a04a28c538f",
  v1PerHeightHash: "56c64e341a09d6198683cbaf1990900ea7a1799aa6e041817723d7e24c55873f",
  sampledRootsHash: "d53d29d60b4c24288e4ec68b4adbe258494ec95b8fb1df5b8ccc272c9ff6f4a7",
  perHeightV2RootsHash: "0a43a5c5d6cd61bd3dc9f489ce4448979670793a89db8cc3db1aaa141ef504b5",
  firstDigestDivergence: Object.freeze({
    stakeTxid: "863692881bd611912a24c43884cfd4ea11a9ceb197a9f1cb2f28efe358f66d9d",
    height: 2094,
    reportedRoot: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    computedRoot: "721bbfba23a5eb720483a3af47e577f31aa99e3f4559edf08bad4879f114ecf6",
  }),
  deviantStakeTxids: Object.freeze([]),
});

export const M4_V28_STATE_ROOTS = Object.freeze({
  v1OnV2Chain: "752cddb0fefb5618a0440168697d9e9102828c32aaaf24b2b3e404771ea6280c",
  v2: "1d9a3be63d89d216531dd13008e640fab2201c3573b681b699c9b0050fcd27f4",
  v1PerHeightHash: "7f1f72dd7175ae90a61b9cc4927aeb14b86ca3ea72a55d185a14ca284b129699",
  sampledRootsHash: "4aac06ce121948f888c195d2c3b8530161d42ba9537dd60ca065efb9ff4bd1eb",
  perHeightV2RootsHash: "f4f530e26e786a10f9a0ee6d0273fca2150d2ae1e63077b6dbc4a453168225c2",
  firstDigestDivergence: null,
  deviantStakeTxids: Object.freeze([]),
});

export const M3_V14_CHAT_SNAPSHOTS = Object.freeze([
  Object.freeze({
    epoch: 1,
    height: 1007,
    root: "21443572485391568159800782191812935835534334817699172242223315142338162256601",
    leafCount: 0,
    nfRoot: "18101384518695869912378216553323356082137226770702874415554608087163944980393",
    nfCount: 0,
  }),
  Object.freeze({
    epoch: 2,
    height: 2015,
    root: "9604487221837762656911151838641620277239053376651965631842579721574982488647",
    leafCount: 14,
    nfRoot: "16654477702061150554479254128766940415774845237113403155755451259049422616620",
    nfCount: 2,
  }),
]);

export const M4_V16_CHAT_SNAPSHOTS = Object.freeze([
  Object.freeze({
    epoch: 1,
    height: 1007,
    root: "11795776767201583351080947751974557213741707607493485913897469785615914601870",
    leafCount: 234,
    nfRoot: "13108197002081790821176794619756717550643734542820329541324264413826129680220",
    nfCount: 200,
  }),
  Object.freeze({
    epoch: 2,
    height: 2015,
    root: "19695818350479192816341362169550464237047830867606535112571555232045217485465",
    leafCount: 359,
    nfRoot: "13219936439376483428114510872544273630940336194777526350619989109093779729541",
    nfCount: 264,
  }),
  Object.freeze({
    epoch: 3,
    height: 3023,
    root: "19695818350479192816341362169550464237047830867606535112571555232045217485465",
    leafCount: 359,
    nfRoot: "13219936439376483428114510872544273630940336194777526350619989109093779729541",
    nfCount: 264,
  }),
]);

export const M3_V21_CHAT_SNAPSHOTS = Object.freeze([
  Object.freeze({
    epoch: 1,
    height: 1007,
    root: "9266403598312946219967156179864290761643928870877293945810798683860931480106",
    leafCount: 14,
    nfRoot: "19932872968498609015704047984477727350261219023251893079690864710027326177230",
    nfCount: 2,
  }),
  Object.freeze({
    epoch: 2,
    height: 2015,
    root: "8570706419188202982196158320129578636655957509680343738064659719572459309360",
    leafCount: 24,
    nfRoot: "16982809537887915385524780430390355877205132827717361327494252080645896377316",
    nfCount: 12,
  }),
  Object.freeze({
    epoch: 3,
    height: 3023,
    root: "7833563529623650948384633309565859805240964816280749476226706602306474464673",
    leafCount: 109,
    nfRoot: "1165134697854039414977013994515743563456994103279089215406929699548092565617",
    nfCount: 56,
  }),
  Object.freeze({
    epoch: 4,
    height: 4031,
    root: "7833563529623650948384633309565859805240964816280749476226706602306474464673",
    leafCount: 109,
    nfRoot: "1165134697854039414977013994515743563456994103279089215406929699548092565617",
    nfCount: 56,
  }),
  Object.freeze({
    epoch: 5,
    height: 5039,
    root: "7833563529623650948384633309565859805240964816280749476226706602306474464673",
    leafCount: 109,
    nfRoot: "1165134697854039414977013994515743563456994103279089215406929699548092565617",
    nfCount: 56,
  }),
  Object.freeze({
    epoch: 6,
    height: 6047,
    root: "7833563529623650948384633309565859805240964816280749476226706602306474464673",
    leafCount: 109,
    nfRoot: "1165134697854039414977013994515743563456994103279089215406929699548092565617",
    nfCount: 56,
  }),
]);

export const M4_V28_CHAT_SNAPSHOTS = Object.freeze([
  Object.freeze({
    epoch: 1,
    height: 1007,
    root: "1079954500745202664063589338760781945954869522988652133653850734679802021705",
    leafCount: 332,
    nfRoot: "2648513079014772965597055175878490387387584802555355481487379147433132214961",
    nfCount: 256,
  }),
  Object.freeze({
    epoch: 2,
    height: 2015,
    root: "12777888438511207404404311004823111408835420477362164255574657630472242171630",
    leafCount: 344,
    nfRoot: "12992991725170455375208549441999098680282843868940502584346747585005976169023",
    nfCount: 264,
  }),
  Object.freeze({
    epoch: 3,
    height: 3023,
    root: "12777888438511207404404311004823111408835420477362164255574657630472242171630",
    leafCount: 344,
    nfRoot: "12992991725170455375208549441999098680282843868940502584346747585005976169023",
    nfCount: 264,
  }),
]);
