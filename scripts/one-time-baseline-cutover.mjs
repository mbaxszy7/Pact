// Temporary W2.4 tool. Stop Pact before either mode. Never import from production.
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'

export const BOOTSTRAP_ENV_KEY = 'PACT_CUTOVER_BOOTSTRAPPED'
const canonicalPath = realpathSync.native ?? realpathSync
export function sameFilesystemPath(left, right, platform = process.platform) {
  return platform === 'win32'
    ? win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase()
    : left === right
}
const script = fileURLToPath(import.meta.url)
const root = dirname(dirname(script))
const persistenceRequire = createRequire(join(root, 'packages/persistence/package.json'))
const migrationsFolder = join(root, 'packages/persistence/drizzle')
const receiptSql =
  'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at INTEGER NOT NULL)'

// 953e4cc0 in journal order. Timestamp, LF/CRLF hashes and the historical 0105 receipt.
const manifest =
  `1789032777704 e8b47f28c9fe1bb56fcd0c6777a43a56040d3df49c990444c1b896ac646527c9 cb2c21b83cce9a3b8b3f27bc352f44b59a6964318570179c7aaddff6a5ab8cf2
1789228881746 6661a2cd1ddb05caa1000737b4f0c5bf397423c93809174762652cf27a0885e6 48f98a79a8c4aae2a1c3d3216d37cd76a95ec95fdf6441cfedfe408de2701624
1789483325226 83c3f168db90d8a28e47dce3779197d44c340d5f27045833574eecbae02a19a4 915e688d44d6e44ccb00a1f8019b4568c62b745ed6ce2b5daa603ae891cedb64
1789493944625 6852b181aae04f5440ce661d8a16d571a13e4329792ad6e121ef8ca24b4f4341 8073bee2de6f8d7a64dc9c0a1f0b674e6e4f96026e0ce0c3c4bbae28a6a2fba3
1789573167512 c97a038be0262fcff679ad22d34791ed514b25c865dc6f120846bbad3a01b7ac 19b1f6174eeb6d8a9805b9d60b7ee34591c51a7c1147f4a08b7bb4e8582485f3
1789578833017 08cc35e995043fead4c3f87d1b969f173da94451956054aee4866c1a136411fd d4ca5936b52bc245becf5afd6956169b17f7ace01830485b54428da4e1182d26
1789612079720 23b38c017d3f057d9c67a48790e8988d90f5ca7a8c040bf1114e9b2ca7b4fc4d
1789613391892 7a587a7ada1e119394ec4a96b79aa6daeabec13aa8639b39145886b957c0117d
1789629713802 4a025e2b291e3b028a89762a225a4e39708c041ca4a128e63762e6268519a571 3ac203ef37f3d308ddb907e92063f2b9aa921d36a222d924c9a7104d094ffc85
1789635184451 655f0f91f266bc16c271893b825c1fa58dc8be481b486fdaf16f5fb0abf2df15 5a8f00706ca160c86ae7e980891b562cff0a19d2ebaf6305a89ad7f55a19a366
1789658375664 886965a7d7472046bacbade0115262d0344ce66cd9f825e338cdf533369e4ea1 013fa0a4212a09cd6f453447e0861746362a8018e0ad51fdd38c7cf1c884b500
1789658989211 cd16b1520201f15b6b673910b89267765b98c7c06fcaf3fc3ce72d3a80e78b74 c426b7c1eef768891659884f45d15cc6a6c80897cef9029f337d0652e4fc75b4
1789662418583 24528c8bb84a1a6d2372314011880982d985a3cea1032d411ab37245af5af510
1789665867370 7822a2c0b5fc8ef8e43c4d420d4a3befd7dd3347ab9155e821fa5bb49e9d745b 94b7e4899d9230f04dbbcb583b771415ee94d9f5d360cce712f39409b227b4b0
1789700297129 1bbed8e7f7545d89c44b4688ec46f3952ca996ca4aaa3b2fcfa76b4a46d7812b d9a44fdf0e7878f66f9d817ef4cb0b7decec27b33bbf0550caa8db75c91ad35e
1790234605238 c1152b5d34a3025222586d156d5a9ff3c26296343040316ccce8793bc92a73d3 78a12d078b52265b115cac0f83c949f42abce92b124946d669ca2494aafc21ae
1790252544253 3c3ef878659f1631dff5848289db30cf1e7ca33c9e877eb6460e6efdd3965c2d 225600f0cb0dd9fe03d4c6faa80b153dc7a5c6fcf1c5eff6a45f078909e4651c
1790300129085 fe90f6abf06128ec5957762699f9248251b3921c37366e47919d60b2429a076a 50959875cbbfe022d2d6cfd2b73dc5ecaa417ea332cff2693d51d6af779de518
1790355232892 e39c24954ccdbd6d821e107f4b7f809ae4e0955662c1c7f3532c5d8a3249b557
1790483375376 a0f749e248bea7d9caa6d5f4f95a24c073ad64e67981d1e6887892dfe0f3fb4f 1b91df36a57fa5261ca8db622ec03b4090171f20a025d27e9ae51150907b0fe7
1790496635660 1525d73ab4c8338d847249099444e1fed7aa4431a925c8f61bd05faf2842c9ef
1790619427556 59a4a08727edab3f97d7df731757d1b4707d784be9592f654563ff94d50b5e9a f682a9d11105f158fe1a2b9bdeedb4a216d2c2d7514431614791dc4312c1f2b0
1790658317178 2a8694fc68332950b0dcdd1bc66962715e795886107ef9527f368b6a985ff9a7 2328dded21e367180df832120343b6f4f8f117c58c86089f47115e7c89fff562
1790676512997 1045a62ae3adb762e29aa89aad968c17e83f9e9984a13f831e87eec83837636a 6b95b067d62e891c4f83758ce9753b5d2d9bbf548a64762c25bf133ff7d98e75
1790676685651 1c904f22b9788f4391799aeecac2b27700a89f6c6ac154ed29fb96a9f4d4e1e4 8465dfadd9c1bf19423b14e2ec4d9b21eae224f4c87742536d04c9fa0aadddf8
1790748155497 eaaac5e4e7b89a426c4ca828dc481bcce29b604296726c17428a8b3eb53047ad 0416ce285353970814e4749448339ade0ac6b2fd52c97c67614416cb4ddc8889
1790796401878 2035a78dca817c21bae171a138be81444e4037c1ba9983c48762501b14bbf337 b0be6b3334750c2b0822af398c201a900bbcbf6f0f0c83db00c6cc2c5a0f8bb0
1790815803792 bce49c875ac98dfe8538a402d0afb66a799b19edc1ad598ce0cce2b878268067
1790818089494 fc212b1079d33bb73610159ea6dfc94954987f4dcff798976a6a1115c3f19b80 9c7f75f5a35d0626ed61a0cf272c9546e41e04f391dc817edb4ae28c3b376264
1790864653335 1347ee02fd710e42307b6030e2ec0723653f2bd4659de88d9aaff463ee0ab3af 6de05191ad73d877a89f7b53f42f06b7a1449fa64893628022663af4daaf9f71
1790865468813 dd95e1be08405cbf557b7ee6053d2279f743c64e37eeb09871fbdd4f317ed555 fabbed994c4fa7a0ad1b6d8a9d117735736019154dcb1644f50bfcdf0db7213c
1790868970428 a74c0897416e412f0e294a8cfff7356beeaec49f373b778408ca88a1abec0051 909734946d63e3d642e9c0831a31418d0566bcde9149fda4420704f8a1ed0316
1790919114807 f6fd89efafb2666f28eeba5f706026e7f6b1fc1456420d33d395a2577d0ba80e 7a553fce35458e2a41f7e8197b6a9bbd27e6e819b90c3a2d45a0dbe1a32556aa
1790928960846 dbb58700a9f37f5cf444558b780c6ab6f37fe3196109f42dd891d185f2a133c1 8524329311df9392800b3cedd2ab03390086655b0f817d4a6cc39396f6dabf41
1790949728890 bc388e00fcc34a9a4a9382b19508fa03b2cf5191bf8be86e26f1dafbdd16e370 6693ae24cdfb7e698685ab0f9f84043abb9181175b486dc6dcef488615db6bc5
1790962420246 892f43ef6e5c5e2cb8d7f385b4950a790ede8990d58e09e2dc49e41883710a17
1790966595674 8a1fb914e04ec1f591f241af294456398f927096f2790b033840973f6fe144bf 901704be29b27a6abd73b39207e8bd12e4facd0f4c17a51488e25108e56b4314
1790968896769 029a3667fe30cec2c36fd39623431ec8517a546d29e391c5a41b70b6f3728e3f
1790999501600 d64f147dbb69b7cad40371068f20008164803055e840035255cc2baca9abf6fd a61dc83168349d0a54e3aa4fce0acf022fdab0891bfad96ee87b3c828f00f99c
1791029511633 fe9441c69636f21b0e3ea5c70cc45bd5ef1e33457f95509ce0737298028b8abb
1791048845160 47726c672cf473ba3211b74292c3f02d30f90446839f4d6bab8fce89ce6ec6bf 6f6719d125e225f48c60721aea8fe2984d8a2f648489f433ab3b16b396e08d85
1791104219182 b34245d0331fe29842953a9a287e4821bb387b732db712dc66dc24e02eba5e2c 3f3a1b69c09c863055162df06dbafcd879fae99d32da56c1fefbe812b70017ec
1791109951168 eb53c67690ac19b9681210764e61ed31f3ef216e260df4bdf28c9fd3ed38cbca f8a333ce30350abdaadee0e55fcfbf7ba01e8038ecd181b0449ddc4d5782597f
1791111764091 6ab6cfcab0b1bc7b1a862d2c7ea410cfb9c6d6abf3d4ee9fc7e6483033d2dc73
1791114909569 d61dab0974979b52c34ee961d19b093dbadd1cd8298213400142864f7d751830 fe18178432572c194d8d62818ffadf5406c24385ef084b3bb742fe244c050371
1791138529688 71073b72cc570f5f950e0fcf6866f02dddf54ef7d239b3c39388ad7a9f2872a4 b55b54c63ce5f843316f8991ae670ea832327d498e6d5c5cca8bc1f5fb853118
1791275606306 ab121b4d3ef54b9aadfdb226aa7eeaf2cc1c0f7f118f59e774eeefd09219781d
1791375761247 56ed421cf941e5a0c096dc6d654872227972d6bd799ce59fa7b4d415c2ef84f8 e052d6762ebbc496707712b5f93e4dc9919972356ec19acdd06864e8ef0ecca4
1791385277023 7122695a94eff0548b919be6322ea3ba74824c46cf7e2eb27c0ec07279dd2c66 f1c552949c1f7cc5432a5b6ad84b35bbe4d509534f6e54ce2e85ab53bf8738e6
1791390723042 4db96ed3da39133d9c1d2ad66e0a8eb542c1b6556e2744dc719da784a7b0137a a835453d0277ea45029fab863f10f39305a8ca0c293627e6802a2228c40eb8fa
1791397352904 fd70afcb67a16df6cfed1da1694a0d3f324a96af91bd40245b93c082753b9b75 83737a789f16c9f1ca3e1fd6c91cceba18c45cb24560b21845d0d5fac215637b
1791451536444 ccea2e2decedd2db731418bef1bf627754087ba0cb7437c5882cceeb9dc5fb32
1791459807489 a365426e7f9b9a1a228f6f40b2dc010d32b7898ba1b82f783d5e2965d08b7e09
1791535543893 5fc16e2902f134508f84135159bb05aa50e0623251957f3d2ed6132834e93ed4 a3e0876e77ebefdbd6f8590135712e5d40542b467e7bae4d80d70ce5c9e734eb
1791537258621 650d20953410f9d59449a178c1a8364bebc227d3c06658505fd8610f5b5660ec e5c90edc0cec23f83e0ceeb57ef41660e60b4a35ba5f065ad58455c1b3df2d86
1791541841166 5dae4014f9fed0978f78dbdac24bf3169764a8e5ce32e48dcc695d2d7ce2eb2c 7cf2dccac1ee5e24f8d4e5c0740cf06cea5c702058a83e0d6c60c15df7b6a413
1791544059512 1de52215e569d5ef71ab3bd148306abe77673851f53eb8283bf2a9c6479c24e7
1791544379352 97aadbd77dc2079c887c4d533e3ce2102f8d9dc771b36019c41143037c1f59af
1791631654404 45bbc0507e89b60da72f891eb0558cad88fb2053cb2c0bf297a37faa0d991c3f 18ecd75c9ae5b3ac50c4784318f6238686df1ca037a0c19ada3f57e401985da1
1791796463377 41065f0a194fdc3fbaf3aa8f0b7aa4428b8cb36759c5d8a2f4cbcfff3f54dbe6 be6b49e51574d00dd0232cc9729506928e72b861396b0bcdd356944e28c50646
1791798884627 9c4717fd23fb60ffbbf436a2f58d587811fab2ae83095a92e1a7dbc5d7a40e5d ff0c0710d9ed451e639f9a2b9bcb0298714412a30500e11f17355e95fa6844f7
1791973394325 2527c4ec85ad291590c3e618ff4eedf39abbd1bd2396998866a55aa83223ff55 5cb5a5e4b671174d0526165db21ceff0aca3a6f6a2c220e61ec33c39921020fe
1792001398385 da1d55aca5714a62a7280142a23da3efd04b585d774493bf186fe4f87d960633 1b37844251a7aca3b798510291c870273bd798e42b9824a05e9ff670871b4fff
1792255223582 bbf72b5027ba2d095401889e5bf55a26d86653f14e46b99781188bb5dd53615e 904e3b622d871ccb12cf41cdaeec583f4a88659a2ce73f618a78b9a2a8b99398
1792256227140 529b20137e50709ce9d95e4ed1ed12459ce723f7f2f405ccc7b70aa5978bcbc0 4d0d211b331727d1066bf7af08deab8f69aa27fa995a47f0f10ef1b2fdc2d5d9
1792256406942 2f52560de58994fd68d29886209c2132f909246ca8cabe7a77dea9efc76072ce
1792256692222 b5643e9aad58b078ee2532e62b5ea1cba89d5e09021c365911745aca3ab63d6a 8f6d8d9acc87aaa1d25bf08481ad85e82377e6ec658edc19c8288a54cd85a984
1792257002582 464e29b0402aace6381ffbdc56c24884b4679e301cd5cc268d001038feaab88c 281d4614a5bbdd6d88627d8bf73e291fd5c7696ed29828294e11c97dc6020d9e
1792257159652 2f1234e92b3ec36aa9fab0ba99dc21332808af3b5947c3a629642a82825b0b73
1792257266552 c5a25907fccbaae528efce4a99abeff164d40a70a5d2429be3ae9ce019b366c3
1792294703784 b86aaa25e09a47488e5710ed3c47c1d0b074dd931e47cba96fbe1be3fd4176c7 ed28d6fa4e1c72189d2b514fc55e8e2b5b7c1dc225d037485a53366c374e6f24
1792337889331 d91603caa5e123bb599510ac0cdb43e5ab034243bc4018cce5c1bd0c0a2e0ddf 9dd51d7cac18e6adb532a2ee50958775321a31372220d53938f88a8f27e302d5
1792392348869 bf39e7f36440b5f481e96886cb0b565553f860bbcfb40818c7667e2782371ea8 67fac4486e4ce5ef8a77eee6ec63c185c6467203c5cc3395bea33995815fd106
1792394111713 7b36aa9b1a563da2561763ddcfc9da890495a63bd70d7e1ff6c3f65bd345a062
1792410407823 45b0edf7a43b632715a9f1e5748a8da5b69cffadc66cf839bd925c650fd996d1
1792645444664 e0df0ca164d1a392d07896c73628d227fb92b0d61679f3866cc376e1ee4fc449 fbaddf65c911eae55d3ee808ef747df688f2d61a4dab06d61c155541c4ccbe5b
1792646515840 f58349d2bf35c98a023d6401e47454a496acc12439e91772744142e30bdb1806 f59ae693e74220cc47d5daa409f61c0aed5cfbb23c7529ef5f065acb93640ad6
1792746723095 81ef65a332bceaa58a4141407faa9eb3ec4f83e44e340d1aa6191e7c2a99fa43 f6220d41ce6fe3ec15bcfe5f917195a7fd26fde585cfd2e508933ec1dde71e71
1792777409135 d1abe894f3ce897c5edf2dc97ed7a53a88d7c01bc64d12eb948ca08dccb90c6e d1680f1c93cb2af9b810cac144e82789b9894eaeea444eae21ced1678fb165e3
1792780331277 98bbda52db868b9edbf3a43bd695e86a5f22851c247e48cb29f5b718d2a1d602 64c1339ab41ad08aba3ff5690774cd0be9c4d68fc087b8e5680573ed8c54a793
1792782920626 9427837c8478904f70a7638c5fc05ae292a01d9ff7cf47763b1d0a5fb37a8efa c2e875a816d862ae3cc21ea36e88a1a40a0b165db9d6860fc7615a053f5ef6ab
1792784837064 3e910a5c3410d227427dac2b0a1e5d84e68dd14d6fcd0c0289d5402cac7964a1 ef958af149a04e79d9f3ac3f3431b29c195cc480fdc2d27f3e453a09dfd6ad28
1792788651305 434384c0ae6c52638422c5b0971e1ddb3c07b0fbc82df0e961fa78cffb37d868 57c871ec6cdec2aaefcf34f38609dc19faa551f66ebeacef444583905600d89e
1792793379314 6996cb535346224b55fa3932543ec8396329c054106fa06e913b7d95c5755c26 a661afa8780351cb5a5e4f1a48391f57d469751d63008612fce1fae8f8f22b09
1792798888334 0a7ecc8e150f9d70758ce266096bbebcce47ab1191e338c2f4dc341cd9d4ded8 83b73b5b4281820bcb8d508b63accefac53c557c4c9daf3a83c2840c7b077672
1792815796906 59bbdc9ecace07f1e4afb788cfd2da7e392f6fa9bf9d2adab01e9a32b8ee25fe b69c65772496f0a0e5b058884668439d9a6505d722972617e8f345ba6cb43449
1792824987836 2bb453fbef71c05ad4ad5cabaf27af09fa3c12a2ab9c9531c6f64de024e95ca5 b3d68cfb003890c8a78af5ec90c2950ddc9b83025a58d4b430a3e0dc31128644
1792826666803 974ee81370a03705207ea5796a7f447abc87a8dac7d9383640316f0c86aba2da 2a667cddca8874f2df9a5f049468de357f432358959f6140b90a3baee9888aed
1792827762109 5460ef12a65bed93a1f019b8ffef525c313c6d7b7f127f48d7e5cbd1da1ef11c fede623c84b721ab4273ea9e606bdca32b376b2aadc47240d9ad8249b8d77f6a
1792827820457 d93ac8bcfc6a01b701f19039963652c7b86f7678075f326d4dab572a08a77108 90199f91b1f8beaa3af7b4f438f2d48f7f8ef55576ad12a82bac38c684747c65
1792827966240 32ff724631136914d5b4b6c05adea593c61b6f79b790e1daacecb6e460fccb9d
1792828182259 7b1a57efc816d7b909ef2c7282110fa4491ece169e5ae1f59fe31d678631c191 d99c38501e184c5c7e2602adc867318a856d5c77510cc9e94ed237ae0e42556f
1792829485983 0f605f195cc472cab6ceb9d035095163550d67a832cc28d555221f54470e2adf
1792829706009 fa71bec88ba99f2abd474651716aca959cb92c08289a91950776bec427190f00 7941f7be2668087111277d8e5faa6a9ce7b1546324c64652c769cb2a20b13af4
1792832619132 bdff47441a136f680f9e210f926744557d3a13ad77bd90f3bc550ff884c9caf8
1792843983775 7f932bd773c39d0a60044b373714f6d472c58b3aa68ba5d4a474a5c277106275
1792875317032 5778b3065311cbc8c605a166d0fc83dd36e785c13572078988d5058c9301565c ca3108b086b2de060aa0f9dcc3ff98e223b78ae7fda8c319bb5d9cf44fe2cbb5
1792896392181 6631341bb0b395d802c1fd556eed55d279d04093de6d75272847d62331f22983
1793694303498 b840bc72739714d4b542562d842267f33c9e181c3cf165878b2b68e3381efd81 78fe131ea7e107fba570a8ff6b89348605e6e592d59dff8e98b3ec3cc0858a3c
1793773499915 43c5946ccdabc077778fca3955650b7b1435505f469420ad76b96a4dc489472b 0cae8321e41925a03e1b5016226ee19d47cda5bbc5485d47dbe57800aae549a7
1794018489367 651055c06c2c1930fd66c857c21de717562159a064f063abcdade4ec20fac102 8c686e3bbd01b83780849d49b8ee82ae96e68fe91644a28edf7a4a4de21d70ed
1794234147970 06b9114120ac54a7718f02ffaaebe8e66974428c1f73238219b109d9ec2e208a
1794285511631 6e3e18515185fe7ada98eebeebdd798f15df740f1991222029c30a35a15f30f8 bb79a976a687e79634fef3c2825adc5029d1e7f5e4691c0bdd07446256017657
1794304479039 324b10ecb1992af7c30bc0afc2df54ccaecc206187e2ecf2e02020cb56d26051 5e604509f764723c27a70f160d49514da26bc548d508f718b126d925dcb67ac0
1794308587353 f7de4f7eaac7c159d1fb804f4f7b72df3887ab44c54861fd799f88ff5b592a0e
1794315022661 0f44dd6853d47ddc3c53dfcd98570866c498bb07ac59f25d58ffed1496cf3378 dfc51676468116bf0e965a178d99ae6cedc7feb97f18aa9e68104dc625c57db3 ee38836d26c694b1116ac2fb615be4d8793ad9a39857978240aab25fb05f03f7
1795006103326 0ea041b67ed5e95edf808f90d263b319616d0ebf55fd0bd3cdb867e44bace989 f14442cd56015aa4e60939bbad2c2db5693ceb591c6f6ce70da6dfa3ce4bce95
1795067976244 6c760c0e2c1ba10a4f628fda4e893588c31556a0a4fbb92a1c644eaa216f58ab 037d2b0e74b4ff4b240e361f506c2bdc6a5f74ee31722c8c6340f3050e64e363
1795889132084 5686f5eaa975e2bd928f35ab534e001199153c76b669ca5bfe2fbe58244eaa28 1dd867c0e32d8e59c3f3939840eca9f771b975664cb6fd713b38503146e77ac2
1795960153129 dfac677d55625e933bcdcb5b952db32974775337489346eec9dddaeac9a07811 fcf2f5d747afbb81d64020843d128c8b1ae081100fc641e3d11a2eb9e7c2b25f
1796026618446 ed112f85abdc31e03982fe12a2cc4c08d6e540e3bc96529b9a8e7a0a40e97f3e 94e1be17d28af492172ac70b7d0aa0ead56651af5f0b02dfe6a131b1af394adf
1796057904081 1e875bd9f6a1cdec1bc428a33ab148059f0eded66c8248b33cbca8380db6aaeb 80755bb4edcc122f9eaa5e8fef9c769e6292341ba3a3e71793045c466614e8c2
1796202288827 1171c3e6e7ecdcc531a8ceb295476b310eef6c146658ba5d12047403191fd329 3631ec34476b882f09aa29eaafe53871cf990b607880f0200bef2c97b8718752
1796204629963 9e3ca211ea9a2f94101281e8a82c761b92b37f1410b1066caea50a5fa26fddf7
1796301745430 18c25e183c2724b0ba86f662bf00b1db64003130814c3e248959117771fbba41 f9fad830064225ea41e6b3e182f9a108b170b115b2fcd747d0954083dd5c5286
1796374147409 618fb2170881aaaa5c4380022eed724b97298482db448634e5000787e390ab23 77bb61d38c6e25e0b09480a8f5c587aedbe99b7f7e821b1f5c012615837bd2c9
1796385199167 df6928360c56ac747931accc0802cbf617fe8a3a511d5eb7bb72c43522ec1418 03b4266e11254cd10e037a39405914e6fc3fb1edd1f2a8e1e570d58e5bb4f60d
1796544908180 8e2370d85cd05292a35b25b9edeb0715e4b74e43d7789fe5bb17a071304750d3 fc18c0bff64b21261c0dfb0a96f6cd18117bd1c71e396ef7709471d1030c9d95
1796613297679 7c02aeb14753bfd0cf0708da85a0c55c340e862e3eda76661fbf2cfbf65a7b88 640af685c4e70603e7cb874934298212e89f9800463e8d8bda51cad8caaef70b
1796653312050 29ab249e4d380d955985cca9f887d48766107a29506d12a0aaac294f48504fcf 4abfcce662a41ee9137352c9ecd7753c40c01c8c3e4fedbd3112de3167df4987
1796694138524 b2abfc2d9f81aee111d55ff5b3219e6b75a13782f9107fb00e3672ba92524a5e 0c1a0b4f4d8ba9e8c09604b428a17e37cb4baf8cb09f48077f82842f4639e4fa
1796740429757 ac43690f6baf36bf22122b01d8241dfb9b387f872a743450392b651d093f1acf 84031d8c1a3747c4f8f9d12c0cdc93ec23063ff4adb78df2e628ad4c24dfd53a
1796746199543 e19fc9d9b94990f04967428da197635dd53c69a4bcfd6f509ded5e37d2293db4 a73359503f7fb9b3e266507935cfec1bf8ae0c2ce522eee7bfb4662d8868abe4
1796786136699 ed37fe98482035f50d8a4b71b2f22f6c61855ff3aec34976de19f169edcfffa7
1796798946496 8f8d94cfe695b5aaba29cbffa1b251f2e9730ae457ea57174ec708cf0a2ffad1 e21875ff6314fb0c1444590981a1d1534d542fba782b73419dc1a03abb3133cb
1796802741969 0027c27482a16049fa0cf3ef9f94b771f9ab1c9f87932a0963e58f1e3b92e2d8 5630d898c43e63bddd915dbac634370df3efa6c225a6d1deeb1d8ca7064a88ea
1796811076673 eaedb411c43822a56a00d8b5ca32108be0e060c9d3a485917b8f0003a26e65e5 acb6ba2d479fecc2679499ca32d011380e99526810fd2ee7b56fa2440fcc7390
1796826889015 2f5796614f3ee950efcbd56a34e133472b8c57bac17afc38e43b9b548879deac
1796920153276 376a6011e2c43591e97a67bc30c85869d2721b632294a48a3c691c5b1d979663 bcde6a5e9226f5bedc1979f0e3b22c9aff0a1ae2cc32adcb9f21cdbd8fd3d064
1797026226934 16dc09e3d7417d15e59a8a12fb6375fc468f6e615a9b17704f61d031261373b3 f750d1dab2c78098d46f8232638dd89cbdd66435c07faacb4a75f3c71875182b
1797142367308 9f049f236eefa69a46cf4c0008c1d25a6add236f8a96c34ce381a71c08e10011 1c769d247d5328ae299601331d7e62bf3dacc78777cb0204cb3b820761dcbb5d
1797230429763 414f779a15ff7ed7537597d7104414e3294ef8fb29cb9db6715d8018ded4b34e b6d193157bc2ac5705b67b067ac42bc62913353524782e5e647e35b936215eab
1797382331822 b3cc7a627f58f1b1df58354f0f4e94e434dfcd7e80f386876e41e57584221b02 7b006e6cbc2f8c0fba1392a1b3f224f46235708dda0fab633914116769ce26dc
1797432797963 333879d43411f7e7f1b896d56bc76c2b3844d9279e084fd371ca83e55ec6c4aa
1797491639364 aa8749fb7907ed4dec2f9e1240c82065e60fc85786d7349704314de82606dcbb a40ed6776ebec881221213db3fab495effda0cb6bab82db668abb567c05ec387
1797591577402 bcd7e5daf712ec76729c30c83922804185698016f1b47c442e84e182c8ecbd9c 75cd8caf97de2cba09aea16adf3dd7ce83854ff004e9fc8a48d643a39d193861
1797674838671 5df6dc5dd8d5240f1e5012ea4d6dc41fa9500901f1186c233211c570bd98b9eb 58294d6a2dfe70607f4b303325f1cea978ff39123b0919f78366821d79961a34
1797686221419 9c3d9613a8ebc665ab422d8a8a1ad1f131f09e90ba0b5190b62246a8e9e634e2 4346abb5158208847847587021a4bd41babe3b057874e79ad9bdea09ee8aba85
1797729990631 a15b31d188bf66a898ead082bb93967cb788471b634c59ba81e7debec949b256
1797775306650 b02db2d6b9247dec401cd37ee926c346269da18119d8778435db189a4d2eefba ffe641651f58753255de28411e4bd94de89852b78d02f293e8e6a48c8461a6f5
1797778605466 8a720548ea4e3edaf2b1e2480b1f550bc226e391427813d92608fad4f9f2474f afc9215bf3e51cc468ed55c4c2b0b2a9eff5d1fa66d39e1fb089d0e8664c3872
1797784286908 97ae57e25ec71e203355ff265ccbd1e62b74de56345f0678f6294b314a661838 37bbbffe7ca37f997617628a3d4f61f5edabdd39f31efb31c1d92fc0a9cf3181
1797791766554 93b8c6a9cb4d9fbe119348cd1d7da31e28bab1561366988fdff0c09ab47ab6d2 c7daabd2bf82f2403bff62c21ff3b7c38d89a6790b18f53d50d3dadac6f814ff
1797857978398 dc4000777ddd6b3d6a2142c27e871c6edfaa2da4193db645d869ee54d867ae79
1797862261757 12802e27c3e4c4078d33f61235bb85a6d48934d594e73bf168988e21973a400f dd6998e8cdd9d18cc614d98fda389dc386ea916b30dbdab1b11748c1ad6129c1
1797870340411 bb3e8ffb508bca8d5a7a4bebf415407b0d80bffa181918c08788dbf4023fa4b3
1798004856113 b129d51ed87bb15ebb3603c4514462894d3cad7092cffaf31870ce875ff5d944 b67371638a8585ee0a95db23fab3c4d452df424caea2f24171213ade8e4a619f
1798172503153 bddc6cc158f56243638c25649f12436eb4867a4b4f1e2c3168f040634b6e60e9 c8fefb8a5acea7923889caf75426b4021bcf01a076f47530a832bbd817cdb3ba
1798247093166 af35fa5b35f5916978d432bdd762097662aeda8cfcfcd3b7b10b30a7b93e3fa0 35697bec43c80513cc9b5a5f13efe90cd5493cde12bae6e9221012f33f7f8aff
1798250586944 3190df24d3d67790f6bfeb0cce60321e0b3a577bc823e57788da7ffea72f3e6a 8df6de3d78b52f1cc662fd4abeb30a357d8085ccf61354f21a6c0d18120a40d3
1798258166716 70ba3a2327b740c50b17a5d9eb529f5759670834ce8a24199021b3f8d765d1c8 61f8688d5ee42e1dc3a3b081dd92d2d077c02269355ec7af132d7de73a248a36
1798290405069 b858133e551a8e17415f63539efd8c05cf5a1f443803cf4088a2a2971a02028f 376394a09e08d45e053853ea068d82464e2f1fdf0c38c45253bcf1eb14b1675e
1798305538658 801bb211b305fca6f76349398146ded743ee4f05e9b3b00bb529e866142f7a41 58ed8ab7bc62a275d7bebbd83203e473505c7107121e46a52a3651c9f7ebfbd8
1798339120602 9e7163a54f20b033a8db9b06c9ce1cec762f4c3a54d0dd3e32aee4cec91c58a2 0464dda7dab2bd1165a019ee9930fbb850b722962fe898f730e1fa089440e03a
1798339120603 c9282fb70fc2bdf82da25db26ed4ce68b27af411e0fe5e07e1bf3b836db573da 8e4b39c4e14f610979159159c25901e6ac22a0572d86ae2e6134016a34ce6366
1798454987689 9ca4aa60e97936df0d3d4c592ae28a3e7b387a51321c9836ee967786439db78d e3d6435137637a5e788ac3f5abaa101ca98ec6997472bbefc7a65cf024a1dd40
1798476539756 c980113b84e0583fe944013d7c4c234550c709f5ed5ce7c28434912a1886dbdf db34c67a32368c310c101a5bd9bc44ad82ef75bd7a4d0e13364fc31497e4eef8`
    .split('\n')
    .map((line) => line.split(' '))

// Replayed with the same schema fingerprint algorithm as the production baseline.
const historical = [
  'd682b50b7d162ed40170b3a70323fdbd1389066ec5fbb06aeb7029620a9ac3f6',
  'bbf1d4c17abc0b7d33e3a9174bf789320dbe669d5a2965ca0c3f97d2c823db0c',
  '061e1adb6d24f0b250d9f7642e724a971746db9f86a919774c38c234daef51cb',
  '0268081ddb494371e236a8049e7f1df019e13ab907ada5ef487d2f6fdcb13b1a',
  '414ce1264c360dcadc623ff847be8c0179b2135201ef5439ff6c26e73d80ef90',
  '21abaa174c07301ba42f96abb4f9aa23b20192f4845e7747f65136ac3f6e5108',
  'dff60dfd26be8e479e60a66efb278d621531ce83dc93dc5529eca32c1320dd07',
]

function fail(code, message = code, details = {}) {
  throw Object.assign(new Error(message), details, { code })
}
const check = (valid, code, reason) => {
  if (!valid) fail(code, reason)
}
const quote = (s) => '"' + s.replaceAll('"', '""') + '"'
const scalar = (db, q, ...args) =>
  db
    .prepare(q)
    .pluck()
    .get(...args)
const ro = { readonly: true, fileMustExist: true, timeout: 0 }
const writerName = '.pact-writer.sqlite'
const abandoned =
  "purpose <> 'cutoff' AND committed_message_id IS NULL AND pending_receipt_id IS NULL AND (source_run_id IS NULL OR purpose = 'answer')"
const legacyLease = "substr(token,1,7)='legacy:'"
const active = "status IN ('starting','running','recovering')"
const integrity = (db) => {
  check(
    isDeepStrictEqual(db.prepare('PRAGMA integrity_check(1)').pluck().all(), ['ok']),
    'INTEGRITY_CHECK_FAILED',
  )
  check(!db.prepare('PRAGMA foreign_key_check').get(), 'FOREIGN_KEY_CHECK_FAILED')
}

async function runtime() {
  const Database = persistenceRequire('better-sqlite3')
  const p = await import('../packages/persistence/src/index.ts')
  const c = await import('../packages/contracts/src/index.ts')
  const { EXPECTED_BASELINE_MIGRATION_HASH, EXPECTED_BASELINE_MIGRATION_WHEN } =
    await import('../packages/persistence/src/baseline-schema-fingerprint.ts')
  const db = await p.PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  try {
    const raw = db.drizzle.$client
    const tree = { type: 'root', children: [{ type: 'text', value: 'Pact 中文' }] }
    check(
      isDeepStrictEqual(p.decodeMarkdownTree(p.encodeMarkdownTree(tree)), tree),
      'ZSTD_UNAVAILABLE',
    )
    check(
      p.computeSchemaFingerprint(raw) === p.EXPECTED_BASELINE_SCHEMA_FINGERPRINT,
      'BASELINE_MISMATCH',
    )
    scalar(raw, "SELECT count(*) FROM search_fts WHERE search_fts MATCH 'pact'")
    const source = readFileSync(join(migrationsFolder, '0000_initial.sql'), 'utf8').replaceAll(
      '\r\n',
      '\n',
    )
    const receipt = raw.prepare('SELECT hash,created_at FROM __drizzle_migrations').get()
    check(
      receipt.hash === EXPECTED_BASELINE_MIGRATION_HASH &&
        receipt.created_at === EXPECTED_BASELINE_MIGRATION_WHEN &&
        receipt.hash === createHash('sha256').update(source).digest('hex'),
      'BASELINE_MISMATCH',
    )
    const tables = [],
      seeds = [],
      rest = []
    for (const sql of source
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean)) {
      // These two composite FK parent keys must exist before session_group_members DML.
      if (
        /^CREATE (?:VIRTUAL )?TABLE /u.test(sql) ||
        /^CREATE UNIQUE INDEX .session(?:s|_groups)_id_project_unique/u.test(sql)
      )
        tables.push(sql)
      else if (sql.startsWith('INSERT INTO ')) seeds.push(sql)
      else if (/^CREATE (?:(?:UNIQUE )?INDEX|TRIGGER) /u.test(sql)) rest.push(sql)
      else fail('UNKNOWN_BASELINE_STATEMENT')
    }
    check(seeds.length === 7, 'BASELINE_SEED_MISMATCH')
    return { Database, p, c, receipt, tables, seeds, rest }
  } finally {
    db.close()
  }
}

function admit(db, rt, requireTarget = false) {
  const invalid = 'DATABASE_INCOMPATIBLE'
  const table = db
    .prepare(
      "SELECT type,wr FROM pragma_table_list WHERE schema='main' AND name='__drizzle_migrations'",
    )
    .get()
  check(table?.type === 'table' && table.wr === 0, invalid)
  const cols = db.pragma("table_xinfo('__drizzle_migrations')")
  check(
    cols.length === 3 &&
      cols.every(
        (col, i) =>
          col.name === ['id', 'hash', 'created_at'][i] && !col.hidden && col.pk === Number(i === 0),
      ) &&
      ['SERIAL', 'INTEGER'].includes(cols[0].type.toUpperCase()) &&
      cols[1].type.toUpperCase() === 'TEXT' &&
      cols[1].notnull &&
      ['NUMERIC', 'INTEGER'].includes(cols[2].type.toUpperCase()),
    invalid,
  )
  const rows = db
    .prepare('SELECT id,hash,created_at FROM __drizzle_migrations ORDER BY rowid LIMIT 158')
    .all()
  const fp = rt.p.computeSchemaFingerprint(db)
  if (
    rows.length === 1 &&
    scalar(
      db,
      "SELECT sql FROM sqlite_schema WHERE type='table' AND name='__drizzle_migrations'",
    ) === receiptSql &&
    rows[0].id === 1 &&
    rows[0].hash === rt.receipt.hash &&
    rows[0].created_at === rt.receipt.created_at &&
    scalar(db, 'SELECT 1 FROM session_catalog_revisions WHERE id=1') === 1 &&
    fp === rt.p.EXPECTED_BASELINE_SCHEMA_FINGERPRINT
  ) {
    if (!requireTarget) fail('DATABASE_ALREADY_CUTOVER')
    integrity(db)
    return 0
  }
  const version = rows.length - 1
  check(
    !requireTarget && version >= 150 && version <= 156 && fp === historical[version - 150],
    invalid,
    'Unsupported source schema or migration count',
  )
  for (const [i, row] of rows.entries()) {
    const [when, ...hashes] = manifest[i]
    check(
      Number(when) === row.created_at && hashes.includes(row.hash),
      invalid,
      'Invalid migration receipt ' + i,
    )
  }
  integrity(db)
  return version
}

const retiredTables = [
  'collaboration_turns',
  'collaboration_turn_authorizations',
  'collaboration_todos',
  'collaboration_todo_revisions',
  'collaboration_required_input_members',
  'collaboration_review_facts',
  'collaboration_result_applications',
  'collaboration_result_operations',
  'collaboration_result_input_responses',
  'collaboration_report_items',
  'run_execution_inputs',
]
const retiredColumns = {
  agent_runs:
    'answer_format peer_proposal_id peer_proposal_target_agent_id peer_proposal_kind peer_proposal_reason peer_proposal_state peer_proposal_accepted_message_id',
  collaboration_tasks: 'ledger_revision processed_watermark',
  conversation_input_batches:
    'dispatch_metadata_json dispatch_information_json user_information_document_json',
  conversation_input_batch_members:
    'source_task_id source_todo_id question_id question_revision answer_resolver response_run_id response_document_json todo_id',
  conversation_queue_operations: 'candidate_carrier_json',
}
const roleKeys = {
  native_agent_contexts: 'role_id',
  agent_runs: 'role_id',
  conversation_messages: 'role_id',
  session_roles: 'id',
  role_delegations: 'target_role_id',
  delegation_role_snapshots: 'role_id',
  native_rebuild_operations: 'role_id',
}

function undoCode(reason) {
  if (reason === null) return null
  if (reason.startsWith('Another Session or Run overlapped')) return 'concurrent_write_overlap'
  if (reason === 'Inherited history is read-only.') return 'inherited_history'
  if (reason === 'Changes from an earlier workspace are read-only.') return 'earlier_workspace'
  if (reason.startsWith('This round changed more than 256 files')) return 'file_limit_exceeded'
  if (reason.startsWith('This round was interrupted before')) return 'recording_interrupted'
  if (reason.startsWith('This round aged out of')) return 'snapshot_aged_out'
  return 'snapshot_unavailable'
}

function summaryJson(json, c) {
  const value = JSON.parse(json)
  const code = undoCode(value.undoUnavailableReason)
  c.workspaceChangeSetSchema.parse({ ...value, undoUnavailableCode: code })
  if (value.undoUnavailableCode === code) return json
  value.undoUnavailableCode = code
  return JSON.stringify(value)
}

const workflowTaskActive =
  '(SELECT active FROM collaboration_tasks WHERE id=workflow_turns.task_id) AS active'

function collaborationJson(json, c, authorizationOnly = false, run, taskActive) {
  const value = JSON.parse(json)
  let changed = false
  function remove(obj, key) {
    if (obj && Object.hasOwn(obj, key)) {
      delete obj[key]
      changed = true
    }
  }
  if (!authorizationOnly) {
    if (value.kind === 'build') fail('UNSUPPORTED_LEGACY_BUILD_TASK')
    const roles = value.stageRoles
    const equivalent =
      roles &&
      roles.planAuthor === value.owner &&
      roles.planReviewer === value.reviewer &&
      roles.codeAuthor === value.owner &&
      roles.codeReviewer === value.reviewer
    if ((roles !== undefined || value.rolePolicy === 'split-stages-v1') && !equivalent) {
      const inactive = taskActive === 0 || taskActive === 0n
      const terminal = inactive && (value.status === 'complete' || Boolean(value.ending))
      // Audit checks execution ownership before conversion reads the same immutable snapshot.
      const owner = run?.get(value.runId)
      if (
        !terminal ||
        value.awaitingDelegationId ||
        (owner &&
          (!['completed', 'failed', 'interrupted'].includes(owner.status) ||
            !['settled', 'not_dispatched'].includes(owner.native_effects_state)))
      )
        fail('UNSUPPORTED_ACTIVE_SPLIT_STAGES')
    }
    if (Object.hasOwn(value, 'rolePolicy'))
      check(value.rolePolicy === 'split-stages-v1', 'UNKNOWN_ROLE_POLICY')
    remove(value, 'rolePolicy')
    remove(value, 'stageRoles')
  }
  const auth = authorizationOnly ? value : value.authorization
  if (auth && Object.hasOwn(auth, 'rolePolicy')) {
    check(auth.rolePolicy === 'split-stages-v1', 'UNKNOWN_ROLE_POLICY')
    remove(auth, 'rolePolicy')
  }
  remove(auth, 'stageRoles')
  remove(auth, 'relayWorkRef')
  remove(auth?.replyIntentBasis, 'stageRoles')
  const schema = authorizationOnly
    ? c.collaborationTurnAuthorizationSchema
    : c.collaborationTaskSchema
  schema.parse(value)
  return changed ? JSON.stringify(value) : json
}

function receivedMetadataJson(json, c) {
  const value = JSON.parse(json)
  let changed = false
  if (Object.hasOwn(value, 'planningAction')) {
    delete value.planningAction
    changed = true
  }
  if (Object.hasOwn(value, 'rolePolicy')) {
    check(value.rolePolicy === 'split-stages-v1', 'UNKNOWN_ROLE_POLICY')
    delete value.rolePolicy
    changed = true
  }
  if (value.replyIntentBasis && Object.hasOwn(value.replyIntentBasis, 'stageRoles')) {
    delete value.replyIntentBasis.stageRoles
    changed = true
  }
  c.collaborationReceivedMetadataSchema.parse(value)
  return changed ? JSON.stringify(value) : json
}

function markdown(json, p) {
  check(Buffer.byteLength(json) <= 40960, 'MARKDOWN_OVER_BUDGET')
  const tree = JSON.parse(json)
  const blob = p.encodeMarkdownTree(tree)
  check(isDeepStrictEqual(p.decodeMarkdownTree(blob), tree), 'MARKDOWN_ROUNDTRIP_FAILED')
  return blob
}

function projectionDocuments(db) {
  return db
    .prepare(`SELECT b.id,b.session_id,b.source_run_id,b.hash,b.bytes,b.chars,
 b.projection_basis,b.sealed,b.projection_pages,count(p.ordinal) n,min(p.ordinal) first,max(p.ordinal) last
 FROM conversation_body_inputs b LEFT JOIN collaboration_markdown_pages p ON p.document_id=b.id
 WHERE b.projection_basis IS NOT NULL OR p.document_id IS NOT NULL GROUP BY b.id`)
    .all()
}

function validProjection(doc) {
  return (
    doc.sealed === 1 &&
    doc.source_run_id !== null &&
    doc.n === doc.projection_pages &&
    doc.first === 0 &&
    doc.last === doc.n - 1
  )
}

function audit(db, rt, prune) {
  const version = admit(db, rt)
  const blockers = []
  const count = (table, where = '1') =>
    scalar(db, 'SELECT count(*) FROM ' + quote(table) + ' WHERE ' + where)
  const report = {
    version,
    migrationCount: version + 1,
    sessions: count('sessions'),
    runs: count('agent_runs'),
    messages: count('conversation_messages'),
    streaming: count('conversation_messages', "state='streaming'"),
    nativeContexts: count('native_agent_contexts'),
    worktrees: count('session_worktrees'),
    legacyLeases: count('workspace_write_leases', legacyLease),
    abandonedBodyInputs: count('conversation_body_inputs', abandoned),
    abandonedBodyParts: count(
      'conversation_body_parts',
      'input_id IN (SELECT id FROM conversation_body_inputs WHERE ' + abandoned + ')',
    ),
    markdown: { pages: 0, rawBytes: 0, compressedBytes: 0 },
    canonicalized: 0,
    blockers,
  }
  const block = (code, details) => blockers.push({ code, ...details })
  function inspect(code, query, validate) {
    for (const row of db.prepare(query).iterate()) {
      const { json: _json, auth: _auth, body: _body, ...ids } = row
      if (!validate) {
        block(code, ids)
        continue
      }
      try {
        validate(row)
      } catch {
        block(code, ids)
      }
    }
  }
  if (!prune && report.abandonedBodyInputs)
    block('ABANDONED_BODY_INPUTS', {
      count: report.abandonedBodyInputs,
      parts: report.abandonedBodyParts,
    })
  for (const table of retiredTables) {
    const n = count(table)
    if (n) block('RETIRED_TABLE_DATA', { table, count: n })
  }
  for (const [table, names] of Object.entries(retiredColumns)) {
    for (const column of names.split(' ')) {
      const n = count(
        table,
        column +
          ' IS NOT NULL AND ' +
          column +
          (table === 'collaboration_tasks' ? ' <> 0' : " <> ''"),
      )
      if (n) block('RETIRED_COLUMN_DATA', { table, column, count: n })
    }
  }
  for (const [table, key] of Object.entries(roleKeys)) {
    for (const row of db
      .prepare(`SELECT rowid,session_id,${key} role_id FROM ${table} WHERE ${key} LIKE 'legacy:%'`)
      .iterate()) {
      block('LEGACY_ROLE', { table, ...row })
    }
  }
  const run = db.prepare('SELECT session_id,status,native_effects_state FROM agent_runs WHERE id=?')
  for (const lease of db
    .prepare(
      'SELECT rowid,session_id,recording,run_id,effect_run_id,prior_run_id FROM workspace_write_leases',
    )
    .iterate()) {
    const ids = { rowid: lease.rowid, sessionId: lease.session_id }
    if (lease.recording !== 0 || !lease.run_id) block('UNCONFIRMED_LEASE', ids)
    for (const id of [lease.run_id, lease.effect_run_id, lease.prior_run_id]) {
      if (id === null) continue
      const r = run.get(id)
      if (
        !r ||
        r.session_id !== lease.session_id ||
        !['completed', 'failed', 'interrupted'].includes(r.status) ||
        !['settled', 'not_dispatched'].includes(r.native_effects_state)
      )
        block('UNSETTLED_LEASE_RUN', { ...ids, runId: id })
    }
  }
  inspect(
    'LEGACY_LEASE_CHECKOUT',
    `SELECT rowid,session_id FROM workspace_write_leases WHERE NOT (${legacyLease}) AND checkout_id LIKE 'legacy:%'`,
  )
  inspect(
    'LEASE_CONFLICT',
    `SELECT session_id,count(*) count FROM workspace_write_leases
 WHERE prior_run_id IS NULL AND NOT (${legacyLease}) GROUP BY session_id HAVING count(*)>1`,
  )
  inspect(
    'ACTIVE_RUN',
    `SELECT id,session_id FROM agent_runs WHERE ${active} AND control_disposition<>'abandoned'`,
  )
  inspect(
    'INVALID_WORKTREE',
    `SELECT id,status FROM session_worktrees WHERE status IN ('creating','active','preserved')
 AND (nullif(trim(canonical_path),'') IS NULL OR nullif(trim(checkout_top_level),'') IS NULL
 OR nullif(trim(managed_root),'') IS NULL OR layout_version IS NULL OR layout_version NOT IN ('legacy','compact-v1','flat-v2'))`,
  )
  inspect(
    'INVALID_HANDOFF',
    `SELECT id,session_id FROM agent_runs WHERE octet_length(lead_handoff_proposal_json)>4096
 OR lead_handoff_state NOT IN ('pending','handed_off','dismissed','superseded')`,
  )
  inspect(
    'INVALID_ANCHOR',
    'SELECT id,session_id,anchor_json json,body FROM anchored_comments',
    ({ id, session_id, json, body }) => {
      const anchor = rt.c.storedCommentAnchor(JSON.parse(json))
      if (anchor.type !== 'cutoff_message' && !(typeof body === 'string' && body.trim().length > 0))
        block('EMPTY_COMMENT_BODY', { id, session_id })
    },
  )
  inspect(
    'INVALID_WORKSPACE_SUMMARY',
    'SELECT id,session_id,workspace_changes_json json FROM agent_runs WHERE workspace_changes_json IS NOT NULL',
    ({ json }) => {
      if (summaryJson(json, rt.c) !== json) report.canonicalized++
    },
  )
  if (
    db
      .pragma('table_info(agent_runs)')
      .some((col) => col.name === 'collaboration_authorization_json')
  )
    inspect(
      'INVALID_COLLABORATION_AUTHORIZATION',
      'SELECT id,session_id,collaboration_authorization_json json FROM agent_runs WHERE collaboration_authorization_json IS NOT NULL',
      ({ json }) => {
        if (collaborationJson(json, rt.c, true) !== json) report.canonicalized++
      },
    )
  const task = ({ json, auth, session_id, id, task_id, active: taskActive }) => {
    try {
      if (collaborationJson(json, rt.c, false, run, taskActive) !== json) report.canonicalized++
    } catch (error) {
      if (
        error.code !== 'UNSUPPORTED_LEGACY_BUILD_TASK' &&
        error.code !== 'UNSUPPORTED_ACTIVE_SPLIT_STAGES'
      )
        throw error
      const value = JSON.parse(json)
      block(error.code, {
        sessionId: session_id ?? value.sessionId,
        taskId: id ?? task_id,
        status: value.status,
      })
      return
    }
    if (auth !== undefined && collaborationJson(auth, rt.c, true) !== auth) report.canonicalized++
  }
  inspect(
    'INVALID_COLLABORATION_INPUT',
    'SELECT id,session_id,metadata_json json FROM collaboration_inputs WHERE metadata_json IS NOT NULL',
    ({ json }) => {
      if (receivedMetadataJson(json, rt.c) !== json) report.canonicalized++
    },
  )
  inspect(
    'INVALID_COLLABORATION_TASK',
    'SELECT id,session_id,active,state_json json FROM collaboration_tasks',
    task,
  )
  inspect(
    'INVALID_WORKFLOW_TURN',
    `SELECT run_id,task_id,state_json json,authorization_json auth,${workflowTaskActive} FROM workflow_turns`,
    task,
  )
  for (const doc of projectionDocuments(db)) {
    if (
      doc.projection_basis === 'markdown-visible-v2'
        ? !validProjection(doc)
        : doc.projection_basis !== null && doc.projection_basis !== 'plain-visible-v1'
    )
      block('INVALID_MARKDOWN', { document_id: doc.id })
  }
  inspect(
    'INVALID_MARKDOWN',
    `SELECT document_id,ordinal,octet_length(tree_json) bytes,
 CASE WHEN octet_length(tree_json)<=40960 THEN tree_json END json FROM collaboration_markdown_pages`,
    ({ json, bytes }) => {
      report.markdown.pages++
      report.markdown.rawBytes += bytes
      report.markdown.compressedBytes += markdown(json, rt.p).length
    },
  )
  const { rawBytes, compressedBytes } = report.markdown
  report.markdown.savedBytes = rawBytes - compressedBytes
  return report
}

// The target inventory drives copying. A missing field must have a reviewed conversion.
function convert(table, row, rt, generation) {
  switch (table) {
    case 'conversation_messages':
      row.content_bytes = BigInt(Buffer.byteLength(row.content))
      row.content_chars = BigInt(row.content.length)
      break
    case 'agent_run_activities':
      row.detail_bytes = BigInt(Buffer.byteLength(row.detail ?? ''))
      row.detail_chars = BigInt(row.detail?.length ?? 0)
      break
    case 'collaboration_markdown_pages':
      row.tree_blob = markdown(row.tree_json, rt.p)
      break
    case 'workspace_change_sets':
      row.undo_unavailable_code = undoCode(row.undo_unavailable_reason)
      break
    case 'agent_runs':
      if (row.collaboration_authorization_json != null)
        row.collaboration_authorization_json = collaborationJson(
          row.collaboration_authorization_json,
          rt.c,
          true,
        )
      row.code_trail_json ??= null
      if (row.workspace_changes_json !== null)
        row.workspace_changes_json = summaryJson(row.workspace_changes_json, rt.c)
      break
    case 'collaboration_inputs':
      if (row.metadata_json !== null)
        row.metadata_json = receivedMetadataJson(row.metadata_json, rt.c)
      break
    case 'workflow_turns':
    case 'collaboration_tasks':
      if (table === 'workflow_turns')
        row.authorization_json = collaborationJson(row.authorization_json, rt.c, true)
      row.state_json = collaborationJson(row.state_json, rt.c, false, undefined, row.active)
      break
    case 'worktree_promotion_operations':
      if (!Object.hasOwn(row, 'operation_kind'))
        Object.assign(row, {
          operation_kind: 'enter',
          source_worktree_id: null,
          exit_action: null,
          discard_changes: 0n,
        })
      break
    case 'session_fork_operations':
      if (!Object.hasOwn(row, 'workspace_mode'))
        Object.assign(row, {
          workspace_mode: 'main',
          source_workspace_root: null,
          target_workspace_root: null,
          checkpoint_id: null,
          workspace_generation: generation.get(row.session_id),
        })
      break
    case 'default_session_settings':
    case 'project_session_defaults':
    case 'session_settings_revisions':
    case 'default_roles':
    case 'project_default_roles':
    case 'session_roles':
      row.pinned_skills_json ??= '[]'
      break
  }
}

function inventory(db) {
  return db
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT GLOB 'sqlite_*' AND name<>'__drizzle_migrations' ORDER BY name",
    )
    .pluck()
    .all()
}

// Hash type and byte length as well as content. No JSON number coercion of SQLite int64.
function digest() {
  const h = createHash('sha256')
  let count = 0
  return {
    add(values) {
      count++
      for (const v of values) {
        const bytes = Buffer.isBuffer(v) ? v : Buffer.from(String(v))
        const type = v === null ? 'null' : Buffer.isBuffer(v) ? 'blob' : typeof v
        h.update(type + ':' + bytes.length + ':').update(bytes)
      }
    },
    finish() {
      return { count, hash: h.digest('hex') }
    },
  }
}

function tableDigest(db, table, ignore = new Set()) {
  const hash = digest()
  for (const row of db
    .prepare('SELECT rowid,* FROM ' + quote(table) + ' ORDER BY rowid')
    .safeIntegers()
    .raw()
    .iterate()) {
    if (!ignore.has(row[0])) hash.add(row)
  }
  return hash.finish()
}
function snapshot(db) {
  return Object.fromEntries(inventory(db).map((t) => [t, tableDigest(db, t)]))
}

function copy(source, target, rt, prune) {
  const available = new Set(inventory(source))
  const generation = source
    .prepare('SELECT workspace_generation FROM sessions WHERE id=?')
    .safeIntegers()
    .pluck()
  const expected = new Map()
  for (const table of inventory(target)) {
    const hash = digest()
    if (available.has(table)) {
      const name = quote(table)
      const cols = target.pragma('table_info(' + name + ')')
      const keys = cols.map((c) => c.name)
      const alias =
        cols.filter((c) => c.pk).length === 1 &&
        cols.some((c) => c.pk === 1 && c.type.toUpperCase() === 'INTEGER')
      const insertCols = alias ? keys : ['rowid', ...keys]
      const insert = target.prepare(
        `INSERT INTO ${name} (${insertCols.map(quote)}) VALUES (${insertCols.map(() => '?')})`,
      )
      let filter = '1'
      if (table === 'workspace_write_leases') filter = 'NOT (' + legacyLease + ')'
      if (prune && table === 'conversation_body_inputs') filter = 'NOT (' + abandoned + ')'
      if (prune && table === 'conversation_body_parts')
        filter = 'input_id NOT IN (SELECT id FROM conversation_body_inputs WHERE ' + abandoned + ')'
      const extra = table === 'workflow_turns' ? ',' + workflowTaskActive : ''
      const query = `SELECT rowid AS sourceRowId,*${extra} FROM ${name} WHERE ${filter} ORDER BY rowid`
      const rows = source.prepare(query).safeIntegers()
      for (const row of rows.iterate()) {
        convert(table, row, rt, generation)
        const values = keys.map((k) => row[k])
        check(!values.includes(undefined), 'UNMAPPED_COLUMN', table)
        hash.add([row.sourceRowId, ...values])
        if (!alias) values.unshift(row.sourceRowId)
        insert.run(...values)
      }
    } else
      check(
        [
          'conversation_message_chunks',
          'agent_run_activity_chunks',
          'pact_skill_preferences',
          'pact_skill_change_proposals',
          'workspace_review_decisions',
        ].includes(table),
        'MISSING_TABLE',
        table,
      )
    expected.set(table, hash.finish())
  }
  return expected
}

function verifyParity(db, expected) {
  const actual = snapshot(db)
  check(Object.keys(actual).length === Object.keys(expected).length, 'TABLE_COUNT_MISMATCH')
  for (const [table, value] of Object.entries(expected))
    check(isDeepStrictEqual(actual[table], value), 'PARITY_MISMATCH', table)
}

function build(db, backup, rt, prune) {
  db.pragma('foreign_keys=ON')
  db.pragma('synchronous=FULL')
  check(
    db.pragma('foreign_keys', { simple: true }) === 1 &&
      db.pragma('synchronous', { simple: true }) === 2,
    'SQLITE_SETTINGS_FAILED',
  )
  const additions = new Map()
  const expected = db.transaction(() => {
    db.pragma('defer_foreign_keys=ON')
    db.exec(receiptSql)
    for (const s of rt.tables) db.exec(s)
    const result = copy(backup, db, rt, prune)
    for (const seed of rt.seeds) {
      const table = /^INSERT INTO (\w+)/u.exec(seed)[1]
      const key = table === 'search_backfill_state' ? 'source_kind' : 'id'
      const stmt = seed.replace(/;$/u, '') + ' ON CONFLICT(' + key + ') DO NOTHING RETURNING rowid'
      additions.set(table, new Set(db.prepare(stmt).safeIntegers().pluck().all()))
    }
    for (const s of rt.rest) db.exec(s)
    db.prepare('INSERT INTO __drizzle_migrations VALUES (1,?,?)').run(
      rt.receipt.hash,
      rt.receipt.created_at,
    )
    db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')")
    check(!db.prepare('PRAGMA foreign_key_check').get(), 'FOREIGN_KEY_CHECK_FAILED')
    return result
  })()
  // Gate 1. rank=1 also verifies the external search_documents content.
  admit(db, rt, true)
  db.exec("INSERT INTO search_fts(search_fts,rank) VALUES('integrity-check',1)")
  // Gate 2. Compare every row in physical order, excluding only newly seeded keys.
  const verified = {}
  for (const [table, original] of expected) {
    const seeds = additions.get(table)
    const copied = tableDigest(db, table, seeds)
    check(isDeepStrictEqual(original, copied), 'PARITY_MISMATCH', table)
    verified[table] = seeds?.size ? tableDigest(db, table) : copied
  }
  return verified
}

function readSessions(pact, { c, p }) {
  const db = pact.drizzle.$client
  const sessions = pact.sessionRepository
  const repo = pact.conversationRepository
  const page = (input) => c.conversationPageSchema.parse(repo.readPage(input))
  for (const { id } of db.prepare('SELECT id FROM projects').all()) {
    pact.searchRepository.search({ projectId: id, query: 'pact', includeArchived: true, limit: 1 })
    let cursor
    const seen = new Set()
    do {
      const result = c.sessionCatalogPageSchema.parse(sessions.readPage(id, cursor))
      cursor = result.nextCursor
      check(!seen.has(cursor?.id), 'CATALOG_CURSOR_STALLED', id)
      seen.add(cursor?.id)
    } while (cursor)
  }
  for (const { id: sessionId } of db.prepare('SELECT id FROM sessions').all()) {
    check(
      c.collaborationSessionSchema.safeParse(sessions.find(sessionId)).success,
      'SESSION_UNREADABLE',
      sessionId,
    )
    let beforeDisplay, incarnation
    for (;;) {
      const result = page({ scope: 'messages', sessionId, beforeDisplay, incarnation })
      if (!result.hasOlder) break
      const first = result.messages[0]?.message
      check(
        first && (!beforeDisplay || first.sequence < beforeDisplay.sequence),
        'MESSAGE_CURSOR_STALLED',
        sessionId,
      )
      beforeDisplay = c.conversationMessageOrder(first)
      incarnation = result.observation.incarnation
    }
    const sent = db
      .prepare(
        'SELECT DISTINCT sent_with_message_id id FROM anchored_comments WHERE session_id=? AND sent_with_message_id IS NOT NULL',
      )
      .all(sessionId)
    for (const request of [
      { scope: 'drafts' },
      ...sent.map(({ id }) => ({ scope: 'comments', messageIds: [id] })),
    ]) {
      let afterPosition
      for (;;) {
        const result = page({ ...request, sessionId, afterPosition })
        if (!result.hasMore) break
        const next = result.comments.at(-1)?.position
        check(next > (afterPosition ?? -1), 'COMMENT_CURSOR_STALLED', sessionId)
        afterPosition = next
      }
    }
    for (const { id: runId } of db
      .prepare('SELECT id FROM agent_runs WHERE session_id=?')
      .all(sessionId)) {
      page({ scope: 'activities', sessionId, runId })
    }
    for (const row of db
      .prepare('SELECT role_id,agent_id FROM native_agent_contexts WHERE session_id=?')
      .all(sessionId)) {
      check(
        c.nativeAgentContextSchema.safeParse(
          repo.nativeContext(sessionId, row.agent_id, row.role_id),
        ).success,
        'NATIVE_CONTEXT_UNREADABLE',
        sessionId,
      )
    }
  }
  for (const { id } of db.prepare('SELECT id FROM session_worktrees').all())
    check(pact.sessionWorktreeRepository.findById(id), 'WORKTREE_UNREADABLE', id)
  for (const { id } of db.prepare('SELECT id FROM workspace_change_sets').all())
    c.workspaceChangeSetSchema.parse(pact.workspaceChangesRepository.summary(id))
  const trees = db
    .prepare('SELECT tree_blob FROM collaboration_markdown_pages WHERE document_id=?')
    .pluck()
  for (const doc of projectionDocuments(db)) {
    const basis = doc.projection_basis
    if (basis === 'markdown-visible-v2')
      check(validProjection(doc), 'MARKDOWN_ORDINAL_MISMATCH', doc.id)
    else {
      for (const blob of trees.iterate(doc.id)) p.decodeMarkdownTree(blob)
      if (basis === null || doc.sealed !== 1 || doc.source_run_id === null) continue
      check(basis === 'plain-visible-v1', 'INVALID_MARKDOWN', doc.id)
    }
    const document = { id: doc.id, sha256: doc.hash, bytes: doc.bytes, chars: doc.chars }
    for (let offset = 0; offset < (basis === 'plain-visible-v1' ? 1 : doc.n); offset++) {
      const result = page({
        scope: 'collaboration-markdown',
        sessionId: doc.session_id,
        runId: doc.source_run_id,
        document,
        offset,
      })
      check(result.basis === basis && result.offset === offset, 'MARKDOWN_READ_FAILED', doc.id)
    }
  }
}

function withDatabase(db, fn) {
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

async function stage(path, backup, rt, prune) {
  const { Database, p } = rt
  reserve(path)
  const verified = withDatabase(new Database(path, { fileMustExist: true }), (db) =>
    build(db, backup, rt, prune),
  )
  // Gate 3. The production owner needs a different directory for its writer lock.
  const pact = await p.PactDatabase.open({ filePath: path, migrationsFolder })
  try {
    readSessions(pact, rt)
  } catch (cause) {
    fail('PRODUCTION_READBACK_FAILED', 'Staging database failed production readback.', { cause })
  } finally {
    pact.close()
  }
  // Gate 4. Even constructor-time recovery is not allowed to remove further rows.
  withDatabase(new Database(path, ro), (db) => {
    admit(db, rt, true)
    verifyParity(db, verified)
  })
  return verified
}

function regular(path, optional = false) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: !optional })
  if (!stat) return null
  check(stat.isFile() && stat.nlink === 1n, 'UNSAFE_DATABASE_FILE', basename(path))
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs]
}
function reserve(path) {
  closeSync(openSync(path, 'wx', 0o600))
}
function files(path) {
  return new Map(['', '-wal', '-shm'].map((s) => [s, regular(path + s, s !== '')]))
}
function requireSingleFile(path) {
  for (const suffix of ['-wal', '-shm', '-journal'])
    check(!regular(path + suffix, true), 'SQLITE_SIDECAR_REMAINS', basename(path) + suffix)
}

function dryRun(path, rt, prune) {
  // Pact reserves an empty SQLite file. Probe without creating a lock or opening the source.
  const lock = join(dirname(path), writerName)
  const lockStat = regular(lock, true)
  if (lockStat) {
    // A non-empty lock database could be in WAL mode. Never open that in a read-only audit.
    check(lockStat[2] === 0n, 'UNEXPECTED_WRITER_FILE')
    try {
      withDatabase(new rt.Database(lock, ro), (db) => db.pragma('schema_version'))
    } catch (cause) {
      if (cause?.code === 'SQLITE_BUSY' || cause?.code === 'SQLITE_LOCKED')
        fail('DATABASE_IN_USE', 'Stop Pact before auditing.', { cause })
      fail('WRITER_LOCK_UNREADABLE', 'Cannot inspect the Pact writer lock.', { cause })
    }
  }
  return auditSnapshot(path, rt, prune, files(path))
}

// Recover WAL only on the private copy. No source handle is held during staging.
async function auditSnapshot(path, rt, prune, before, backupPath) {
  check(
    !sameFilesystemPath(canonicalPath(tmpdir()), canonicalPath(dirname(path))),
    'TEMP_DIRECTORY_IS_SOURCE',
  )
  const temp = mkdtempSync(join(tmpdir(), 'pact-cutover-'))
  try {
    const snapshotPath = join(temp, 'pact.sqlite')
    for (const [suffix, stat] of before)
      if (stat) copyFileSync(path + suffix, snapshotPath + suffix, constants.COPYFILE_EXCL)
    check(isDeepStrictEqual(before, files(path)), 'SOURCE_CHANGED')
    const db = new rt.Database(snapshotPath, { fileMustExist: true, timeout: 0 })
    try {
      const report = audit(db, rt, prune)
      if (!backupPath) return { mode: 'dry-run', ok: !report.blockers.length, ...report }
      if (report.blockers.length)
        fail('CUTOVER_BLOCKED', 'Resolve reported blockers before cutover.', { report })
      const deadline = Date.now() + 60000
      await db.backup(backupPath, {
        progress: () => {
          check(Date.now() < deadline, 'BACKUP_TIMEOUT')
          return 256
        },
      })
      return report
    } finally {
      db.close()
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function checkpoint(db) {
  db.pragma('synchronous=FULL')
  const [status] = db.pragma('wal_checkpoint(TRUNCATE)')
  check(status.busy === 0, 'CHECKPOINT_BUSY')
  check(db.pragma('journal_mode=DELETE', { simple: true }) === 'delete', 'JOURNAL_MODE_BUSY')
}

function verifyFinal(path, rt, verified) {
  withDatabase(new rt.Database(path, ro), (db) => {
    admit(db, rt, true)
    verifyParity(db, verified)
  })
}

async function apply(path, rt, prune) {
  const { Database } = rt
  const dir = dirname(path)
  const writerPath = join(dir, writerName)
  regular(writerPath, true)
  const writer = new Database(writerPath, { timeout: 0 })
  const warnings = []
  let backupPath,
    stagingPath,
    committed = false
  try {
    try {
      writer.exec('BEGIN EXCLUSIVE')
    } catch (cause) {
      fail('DATABASE_IN_USE', 'Stop Pact before cutover.', { cause })
    }
    const stamp = new Date()
      .toISOString()
      .replaceAll(/[-:]/gu, '')
      .replace(/\.\d{3}Z$/u, 'Z')
    const reserved = path + '.pre-cutover-' + stamp + '-' + randomUUID().slice(0, 8) + '.bak'
    reserve(reserved)
    backupPath = reserved
    const initial = files(path)
    const report = await auditSnapshot(path, rt, prune, initial, backupPath)
    regular(backupPath)
    withDatabase(new Database(backupPath, { fileMustExist: true, timeout: 0 }), checkpoint)
    requireSingleFile(backupPath)
    const backupStamp = regular(backupPath)
    const backup = new Database(backupPath, ro)
    let verified
    try {
      check(isDeepStrictEqual(audit(backup, rt, prune), report), 'BACKUP_MISMATCH')
      const isolated = join(dir, '.cutover-staging-' + randomUUID())
      mkdirSync(isolated, { mode: 0o700 })
      stagingPath = join(isolated, 'pact.sqlite')
      verified = await stage(stagingPath, backup, rt, prune)
    } finally {
      backup.close()
    }
    requireSingleFile(backupPath)
    withDatabase(new Database(stagingPath, { fileMustExist: true, timeout: 0 }), checkpoint)
    requireSingleFile(stagingPath)
    const staged = regular(stagingPath)
    verifyFinal(stagingPath, rt, verified)
    const oldDir = join(dir, '.cutover-old-' + randomUUID())
    mkdirSync(oldDir, { mode: 0o700 })
    const moved = []
    try {
      requireSingleFile(backupPath)
      requireSingleFile(stagingPath)
      check(isDeepStrictEqual(backupStamp, regular(backupPath)), 'BACKUP_CHANGED')
      check(isDeepStrictEqual(staged, regular(stagingPath)), 'STAGING_CHANGED')
      check(
        isDeepStrictEqual(initial, files(path)) && !regular(path + '-journal', true),
        'SOURCE_CHANGED',
      )
      for (const suffix of ['-wal', '-shm', '']) {
        if (!initial.get(suffix)) continue
        const from = path + suffix
        const to = join(oldDir, basename(from))
        check(isDeepStrictEqual(initial.get(suffix), regular(from)), 'SOURCE_CHANGED')
        renameSync(from, to)
        moved.push({ from, to })
      }
      requireSingleFile(path)
      check(!regular(path, true), 'SOURCE_CHANGED')
      check(isDeepStrictEqual(staged, regular(stagingPath)), 'STAGING_CHANGED')
      check(isDeepStrictEqual(backupStamp, regular(backupPath)), 'BACKUP_CHANGED')
      renameSync(stagingPath, path)
      committed = true
    } catch (cause) {
      const failures = []
      for (const { from, to } of moved.toReversed()) {
        try {
          check(!regular(from, true), 'RESTORE_DESTINATION_OCCUPIED')
          renameSync(to, from)
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length)
        fail(
          'CUTOVER_ROLLBACK_FAILED',
          'Restore incomplete. Preserve the original file group and backup.',
          { cause, failures, oldDir },
        )
      try {
        rmdirSync(oldDir)
      } catch {
        /* Preserve the original failure. */
      }
      throw Object.assign(cause, { swapFailed: true })
    }
    try {
      verifyFinal(path, rt, verified)
    } catch (cause) {
      throw Object.assign(cause, { oldDir })
    }
    for (const directory of [oldDir, dirname(stagingPath)]) {
      try {
        if (directory === oldDir) {
          for (const { to } of moved) unlinkSync(to)
        } else unlinkSync(join(directory, writerName))
        rmdirSync(directory)
      } catch {
        warnings.push({ code: 'CUTOVER_COMMITTED_CLEANUP_PENDING', directory })
      }
    }
    return {
      mode: 'apply',
      ok: true,
      committed,
      ...report,
      backupPath,
      finalBytes: lstatSync(path).size,
      warnings,
    }
  } catch (error) {
    try {
      if (!committed && backupPath && regular(backupPath, true)?.[2] === 0n) {
        unlinkSync(backupPath)
        backupPath = undefined
      }
    } catch {
      // A locked empty reservation must not mask the cutover failure.
    }
    if (committed)
      fail('CUTOVER_COMMITTED_VERIFICATION_FAILED', 'Replacement completed. Do not retry.', {
        committed,
        oldDir: error.oldDir,
        backupPath,
        cause: error,
      })
    throw Object.assign(error, { backupPath, stagingPath })
  } finally {
    try {
      writer.close()
    } catch (error) {
      if (!committed) fail('LOCK_RELEASE_FAILED', 'Writer close failed.', { cause: error })
      warnings.push({ code: 'CUTOVER_COMMITTED_CLEANUP_PENDING', path: writerPath })
    }
  }
}

/** Programmatic entry for fixtures. A blocked dry-run returns ok=false and blocker rows. */
export async function runBaselineCutover(options = {}) {
  const { mode, dbPath, db, pruneAbandonedBodyInputs = false, ...unknown } = options
  check(Object.keys(unknown).length === 0, 'INVALID_OPTIONS')
  check(mode === 'apply' || mode === 'dry-run', 'INVALID_MODE')
  check(
    typeof pruneAbandonedBodyInputs === 'boolean' &&
      !(dbPath !== undefined && db !== undefined) &&
      dbPath !== null &&
      db !== null,
    'INVALID_OPTIONS',
  )
  const requested = dbPath ?? db ?? join(root, '.pact-data/dev/pact.sqlite')
  check(
    typeof requested === 'string' &&
      requested.length > 0 &&
      requested === requested.trim() &&
      !requested.includes('\0'),
    'INVALID_PATH',
  )
  const rt = await runtime()
  const absolute = resolve(requested)
  const path = join(canonicalPath(dirname(absolute)), basename(absolute))
  check(path === path.trim() && basename(path).toLowerCase() !== writerName, 'INVALID_PATH')
  regular(path)
  check(!regular(path + '-journal', true), 'SOURCE_JOURNAL_PRESENT')
  return mode === 'apply'
    ? apply(path, rt, pruneAbandonedBodyInputs)
    : dryRun(path, rt, pruneAbandonedBodyInputs)
}

async function main() {
  const argv = process.argv.slice(2)
  const { values } = parseArgs({
    args: argv,
    options: {
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
      db: { type: 'string' },
      'prune-abandoned-body-inputs': { type: 'boolean' },
    },
  })
  check(
    Boolean(values.apply) !== Boolean(values['dry-run']),
    'INVALID_MODE',
    'Select exactly one of --dry-run or --apply.',
  )
  if (!process.versions.electron || process.env[BOOTSTRAP_ENV_KEY] !== '1') {
    const desktopRequire = createRequire(join(root, 'apps/desktop/package.json'))
    const bin = desktopRequire('electron')
    const loader = pathToFileURL(persistenceRequire.resolve('tsx')).href
    const child = spawnSync(bin, ['--import', loader, script, ...argv], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', [BOOTSTRAP_ENV_KEY]: '1' },
      shell: false,
      stdio: 'inherit',
    })
    if (child.error) throw child.error
    if (child.signal) process.kill(process.pid, child.signal)
    else process.exitCode = child.status ?? 1
    return
  }
  const result = await runBaselineCutover({
    mode: values.apply ? 'apply' : 'dry-run',
    dbPath: values.db,
    pruneAbandonedBodyInputs: values['prune-abandoned-body-inputs'],
  })
  console.log(JSON.stringify(result, null, 2))
  if (!result.ok) process.exitCode = 1
}

if (
  process.argv[1] &&
  process.argv[1] !== '-' &&
  sameFilesystemPath(canonicalPath(process.argv[1]), canonicalPath(script))
) {
  main().catch((error) => {
    // Never print raw conversation content, JSON validation inputs or lease tokens.
    const { code, report, backupPath, stagingPath, oldDir, committed, swapFailed } = error
    console.error(
      JSON.stringify(
        {
          ok: false,
          code: code ?? 'CUTOVER_FAILED',
          report,
          backupPath,
          stagingPath,
          oldDir,
          committed,
          ...(swapFailed ? { message: error.message } : {}),
        },
        null,
        2,
      ),
    )
    process.exitCode = 1
  })
}
