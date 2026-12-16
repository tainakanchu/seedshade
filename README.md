# Seedshade

ブラウザだけで動く、音に反応するフルスクリーン・ビジュアルツールです。マイク / ライン入力 / ループバック（デスクトップ音声）を解析し、なめらかで音楽に反応するビジュアルを描画します。OBS のブラウザソースや、プロジェクター用のフルスクリーンブラウザに常駐させて使う前提で設計しています。

- **Semantic Synth 専用**。seed から GLSL シェーダそのものを合成して描画します（後述）
- **WebGL2 必須**。three.js / p5 などの外部描画ライブラリは不使用
- 透過背景に対応。OBS のオーバーレイとしてそのまま重ねられます
- **シード（look gacha）** によって見た目が劇的に変化します（後述）
- 設定は localStorage に保存され、URL パラメータで上書き可能

## 技術スタック

- Vite + React 18 + TypeScript (strict)
- 描画・音声解析は素の TypeScript クラス（React は UI / 設定のみ）
- ランタイム依存は React のみ

## クイックスタート

```bash
pnpm install
pnpm dev
```

ブラウザで表示された URL（通常 `http://localhost:5173`）を開きます。初回はマイク（音声入力）の許可を求められます。**許可するとビジュアルが音に反応し始めます。**

- ブラウザの自動再生制限により、起動直後は音声が止まったままのことがあります。その場合はパネルの **「▶ Click to start audio」** ボタンを一度クリックしてください。
- 入力デバイスはパネルの **Input device** から選べます（許可後にデバイス名が表示されます）。

## キーボードショートカット

入力欄にフォーカスがあるときは無効になります。

| キー | 動作 |
| --- | --- |
| `H` | コントロールパネルと Timeline の表示 / 非表示。音声デバッグも閉じる |
| `I` | 音声解析と Auto Director のデバッグ表示（パネル非表示中は無効） |
| `A` | メイン窓の Auto Director を ON / OFF |
| `F` | フルスクリーン切り替え |
| `B` | 背景（黒 / 透過）の切り替え |
| `R` | シード（look gacha）を引き直す（ガチャ） |
| `D` | Semantic Synth の Generator 構成はそのまま、細部だけ引き直す（reroll details） |
| `S` | Scene Deck 窓を開く（`?deck=1`。BroadcastChannel、bridge 不要） |
| `T` | タップテンポ（手動 BPM 入力） |

パネルはマウスを止めると約 3 秒で自動的にフェードアウトし、カーソルも隠れます。マウスを動かすと再表示されます。

## シード（look gacha）

パネル上部の **Look** にシード文字列を入力すると、その文字列から**決定論的に**ビジュアル全体の「個性」が生成されます。色だけでなく、配色モード・要素数・サイズ・モーション速度・対称数・回転方向・ゆらぎ、そして Generator の組み合わせまで一括で変化するので、シードを引き直すたびにガチャを引くように見た目が大きく変わります。

- パネルの **🎲 ボタン**（またはキーボードの `R`）を押すと、`neon-tiger-042` のような読みやすいランダムシードが生成され、即座に反映されます。
- 同じシード文字列からは**必ず同じ見た目**が再現されます（フレームをまたいでも安定）。気に入った見た目はシード文字列を控えておけば再現できます。
- シード入力欄は **Enter キー** または**フォーカスを外した（blur）**タイミングで適用されます（1 文字ごとには反映されません）。

## パフォーマンスと対応環境

- **ノートPC の内蔵 GPU（iGPU）での 1080p 常用**を想定しています。
- GL キャンバスの **DPR（デバイスピクセル比）は最大 1.5 に制限**しています（高解像度ディスプレイでの過負荷を回避）。
- **WebGL2 が必須**です。非対応の環境では「WebGL2 が必要です」と表示され、何も描画されません。コンテキストロスト時は自動復帰します。
- 背景を透過にしたときは描画も透過のまま出力されるので、OBS の透過オーバーレイにそのまま使えます。

## Semantic Synth

本ツールが描画するのは、**seed から GLSL シェーダそのものを合成する**「Semantic Synth」です。

- Source / Field / Modifier / Material の 4 カテゴリ・計 127 種類の Generator の中から、seed に基づいて決定的に組み合わせを選び、GLSL を組み立てて描画します。固定の描画ロジックではなく、**都度合成される「実験的な」映像**です。
- 選ばれる組み合わせは look gacha の **シードがそのまま効きます**。同じシードなら同じ Generator 構成・パラメータ・Look が常に再現されます。
- シードを引き直す（🎲 / `R`）と、**ハード切替ではなくクロスフェード**で新しい Look へ滑らかに遷移します。
- **Generator の構成（どの operator を使うか）は変えずに、パラメータ・変調・配色・composition だけ変えたい**こともあります。その場合は 🎲 の隣の **🧬 ボタン**（またはキーボードの `D`）を使ってください。同じ Generator 構成のまま細部だけ新しいシードで引き直されます（`vj-tweak.mjs --reroll` でも同じことができます）。構成そのものは変わらないので、後述のオーディオ・リアクション（拍で起きるグリッチの種類）も変わりません。
- bass / mid / treble / level などの音声解析結果が Patch 内のパラメータを変調し、音楽にゆったり反応します。

#### 旧シーンの見た目も Generator として残っています（オーディオ・テクスチャ）

旧シーン（Bars / Radial / Waveform / Lissajous / Rings / Particles / Fluid / Smoke / Aurora）の見た目は、Semantic Synth の Generator としてガチャの候補に残っています: `spectrumBars`（スペクトラム・バー、ピークホールド付き）、`spectrumRadial`（円形スペクトラム）、`oscilloscope`（オシロスコープ）、`lissajousScope`（X-Y リサージュ）、`beatRings`（拍で広がる多角形リング）、`particleField`（上昇 / 軌道 / 雨 / 星空のパーティクル）、`inkMarble`（墨流しマーブル）、`smokeFog`（煙）、`auroraCurtain`（オーロラ）。Lava は既存の `lavaBlobs` がそのまま担当します。

スペクトラム系とオシロ系は新しい「オーディオ・テクスチャ」を読みます。Generator が `audio: ['spectrum' | 'wave']` を宣言すると、その Patch にだけ `uSpectrum`（128 バンドの対数スペクトラム。アタック / リリースの平滑化とピークホールド付き）と `uWave`（256 サンプルの波形 + リサージュ用の X/Y ペア）が毎フレーム GPU に送られます。宣言しない Patch のシェーダは従来と 1 バイトも変わりません。無音時はスペクトラムが 0、波形はフラットになります。テストやカバレッジ計測、Deck のサムネイルでは、時間に依存しない固定の合成信号を使います。

`vj:gen` では「スペクトラム」「オシロ」「リサージュ」「オーロラ」「煙」「パーティクル」「リング」「マーブル」で呼び出せます。

#### 拍で起きることは Patch ごとに違います（オーディオ・リアクション）

Generator の大半は音の uniform を読まないので、**画面全体に効く音の反応は Patch 共通の層**が担っています。以前はここが「軽いズームイン＋明るさの持ち上げ」の 1 種類しか無く、どのシードを引いても拍で起きることは同じでした。今はこの層がカタログになっていて、**Patch ごとに座標系の反応 1〜2 種類＋色の反応 1 種類**が決定的に選ばれます。

| 座標に効く | 色に効く |
| --- | --- |
| `punchZoom` 拍の頭で画面が寄る | `rgbSplit` 拍で R/B が横にずれる（色収差グリッチ） |
| `sliceShift` 横帯ごとに水平にずれる（テープが飛ぶようなグリッチ） | `echoGhost` 拍で少し縮んだ残像が背後に重なる |
| `blockCrush` 拍でマクロブロックに潰れる | `hueSlam` 拍で色相が飛ぶ |
| `jitter` 拍で画が飛び、高域で細かく震える | `posterCrush` 拍で階調が段々に潰れる（ビットクラッシュ） |
| `spinKick` 拍で回転が蹴られる | `invertFlash` 強い拍だけ一瞬ネガになる |
| `waveTear` 走査線が横に裂けて流れる | `scanGlow` 走査バンドが流れ、拍で光る |
| `mirrorSnap` 拍で鏡像に畳まれる | `channelRoll` 強い拍で RGB が入れ替わる |

- どれが載るかは **Operator の構成（トポロジ）から決まります**。シードを引き直して構成が変われば、拍で起きることも変わります。
- 乱数のパターン（どの帯がずれるか等）はシードで変わるので、同じリアクションでも Patch ごとに違う崩れ方をします。
- `rgbSplit` / `echoGhost` は拍の瞬間だけシェーダを追加で評価します。重い Patch（heavy な Generator 入り、または厚いスタック）には載りません。
- **無音では完全に無効**です。リアクション層は音が止まると恒等変換に落ち、Patch 素の見た目に戻ります。
- 変調ルート（Patch 内パラメータへの結線）側も、「大きさ」に偏らないよう効き方ごとに重みを付けて選んでいます。歪み・輝き・動きにも同じくらい票が回ります。

#### 動きは音で駆動されます

Semantic Synth の時間は、音が無くても一定の速さで進み続けるのではなく、**音の大きさで進む速さが変わります**。

- **無音のときはほぼ止まります**（通常速度の 5% 程度）。引きによって「音と関係なくギュインギュイン動く」Patch が出てしまうのを、Generator 側ではなく時間軸の側で止めています。
- 音が入ると素早く等速まで立ち上がり、止まったあとは 1 秒弱かけてゆっくり減速します（急停止するとカクついて見えるため）。
- BPM がロックしていれば全体の速さがテンポに追従し（0.7〜1.25 倍）、拍の頭で少しだけ前に押されます。ブレイク中はグリッドが自走していても**無音なら動きは増えません**。
- Patch ごとの動きの速さ（`composition.speed`）も効きます。上限は 1 倍なので、引きによって従来より速くなる Patch はありません。

#### 音で画が消えることはありません

大音量が続く環境（クラブなど）で画面が真っ暗になり続ける、という事故を構造的に防いでいます。

- 自動生成される変調ルートは**必ず unipolar かつ正の量**なので、音は常に「足す」方向にしか効きません。無音時の見た目が下限で、音が入るほど増えます。
- 変調先は「増える = 見える / 動く」パラメータの**許可リスト**に限定しています。`threshold` / `gate` / `dropout` のような、上げると絵が消えるパラメータは自動では選ばれません（手で組んだ Patch には制限はかかりません）。
- 全 Patch 共通で、拍に合わせた軽いズームイン（5%）と明るさの持ち上げ（15%）、音量に応じたズーム（6%）が main() に入ります。Generator 側が音の uniform を読まなくても最低限は音に反応します。
- その上に載るオーディオ・リアクションも、**暗くする方向の効果は拍のエンベロープにだけ**乗せています（音量では暗くしません）。走査線のような表現も明るくする側だけで作ってあるので、大音量が続いても減光は持続しません。
- 負荷が高い環境ではフレーム時間を監視し、**内部レンダリング解像度を自動的に段階的に下げて**フレームレートを維持します（余裕が戻れば解像度も自動的に戻ります）。

### Timeline パネル

画面右側の **Timeline パネル**では、数秒〜数小節先の演出イベント（シード変更やトランジションなど）をあらかじめ予約でき、演出の流れを JSON として記録・再生できます。詳細は Issue #3 の RFC を参照してください。

## Scene Deck（別窓ポン出し）

Resolume のシーン一覧のように、**別窓で 8 スロットのバリエーションをポン出し**できます。メイン窓（semantic-synth）のいまの Patch をベースに、同じ Generator 構成のままパラメータ違いを 8 面自動生成し、キーボードで即遷移させます。通信は同一オリジンの **BroadcastChannel**（`seedshade-deck-v1`）だけで、`pnpm bridge` も `?bridge=1` も不要です。

デッキ窓では AudioEngine / Renderer は起動しません（マイク許可プロンプトも、常時の GPU 負荷も無し）。メイン窓をプロジェクター出力、Deck を手元の操作卓にする運用を想定しています。

### 現場セットアップ

1. メイン窓を `?ui=hide` で開く（必要なら `?seed=…`）
2. メイン窓で **`F`** を押してフルスクリーンにする。Fullscreen は**メイン窓側のユーザー操作が必要**で、Deck からリモートでは入れない
3. メイン窓で **`S`** を押して Deck を開く
4. 以後の操作（seed ガチャ / hue / 背景 / タップテンポ / lock）は全部 Deck から

### 開き方

- コントロールパネルの **Scene Deck** ボタン
- メイン窓で **`S`**（`D` は reroll details。Issue #51 では `D` と書いてあったが、PR #49 で `D` が細部ガチャに使われているため `S`）
- URL に `?deck=1`（または `?deck=true`）。窓名 `vj-scene-deck` なので連打しても窓は増えない

### 使い方

1. メイン窓を開いておく
2. デッキ窓を開くと、現行 Patch から 8 面（BASE + V1…V7）が生成される。WebGL2 があればサムネイルが 1 枚ずつ埋まる（無ければ色チップのまま）。画像（サンプラー）を使う Patch はサムネイルを透明なダミーテクスチャで描くため、ほぼ空の絵になる（スロットはラベルと detail で判別できる）
3. `1`–`8` でポン出し。`Shift+数字` は選択中プリセットを無視して cut。`X` でトランジションを cut → default → slow と巡回（以前は `T`。`T` はタップテンポに変更）
4. `←` `→` `↑` `↓` で 4×2 のカーソル、`Enter` / `Space` でそのスロットを出す
5. `R` でライブ Patch を取り直して再生成、`G` で base を保ったまま bankSeed ガチャ
6. 自動送り: `A` で ON/OFF、`M` で秒 / 小節、`-` / `=` で間隔。順序はツールバーの seq / rnd（rnd はいまのスロット以外）
7. 秒・小節とも、無音が 4 秒続いたときや入力停止・切断中は自動送りを休止。復帰時に間隔を数え直す。小節モードはメイン窓が tempo LOCK または TAP のときだけ進む
8. 操作卓: `Q` seed ガチャ、`W` 細部 reroll、`B` 背景、`H` hue 固定トグル、`[` / `]` hue ∓15°、`T` タップテンポ、`,` / `.` テンポ ÷2 / ×2、`/` テンポ AUTO、`L` Timeline lock 30s トグル
9. 手札は自動保存される。`A`〜`H` はクリックで呼出、`Shift+クリック` で保存。`Shift+S` は次の空きスロットへ。JSON copy / paste で持ち運び（詳細は「手札の保存」）

| キー | 動作 |
| --- | --- |
| `1`–`8` | スロットをポン出し |
| `Shift+数字` | cut でポン出し |
| `←` `→` `↑` `↓` | 4×2 カーソル |
| `Enter` / `Space` | カーソル位置を出す |
| `T` | タップテンポ（**変更**。以前はトランジション巡回） |
| `X` | トランジション巡回（`T` から**移動**） |
| `,` / `.` | テンポ ÷2 / ×2 |
| `/` | テンポ AUTO |
| `Q` | seed ガチャ（メイン窓 `R` 相当。Deck の `R` は bank 再生成） |
| `W` | 細部 reroll（メイン窓 `D` 相当） |
| `B` | 背景トグル |
| `H` | hue 固定トグル（fixed に入るとき現在 hue を固定） |
| `[` / `]` | hue 固定 ∓15° |
| `L` | Timeline lock 30s ⇄ 解除 |
| `A` | Deck 側 auto 送り ON/OFF |
| `M` | auto の秒 / 小節 |
| `-` / `=` | auto 間隔 |
| `R` | ライブ Patch から bank 再生成 |
| `G` | bank ガチャ |
| `Shift+S` | いまの手札を次の空きスロット（無ければ `A`）へ保存 |
| `F` | **この窓**のフルスクリーン（メイン窓の出力全画面にはならない） |

手動でポン出した位置から自動送りが続きます（秒タイマーはリセット）。バンクはトリガーのたびに作り直さないので、「さっきの 3 番」が消えません。Claude Code / `vj-tweak` / seed ガチャでメインの画がバンクの外に出たら **BASE CHANGED** が出るので、`R` で取り直してください。

### MIDI

Scene Deck 窓だけで Web MIDI を受けます（メイン窓には載せません）。**Deck が背面・非フォーカスでも効きます**（Web MIDI はフォーカス不要）。

- **Chrome / Edge**: 標準対応
- **Firefox**: Web MIDI 用の site permission add-on が必要（108+）
- **Safari**: 非対応。Deck は落ちず「MIDI 非対応」と出ます

使い方:

1. Deck の MIDI パネルで **MIDI** を押す。権限は **2 段**（MIDI 本体と SysEx）。両方許可する
2. nanoPAD2 は SysEx の **Search Device**（Family ID `12 01`）で確定し、**Native KORG Mode** に入る。`native` バッジが出る。入れなければ Current Scene Data Dump でパッドの Note# からマップを自動生成する
3. **learn** を ON にし、割り当てたい action を選んでパッド / CC を叩く（nanoPAD2 以外、または Native を使わない場合）。同じトリガーが既にあれば上書き（警告）。`Esc` で learn 終了。learn 中もキーボードのパッドは使える
4. マッピングは `localStorage` キー `seedshade-deck-midi-v1`（`{ activeMapping, nanopad: { preferNative, swapRows } }`）。JSON 書き出し / 読み込みで別 PC へ持てる

**Native mode の in / out**: 接続時に Native In、Deck 窓を閉じる（またはリロードする）ときに Native Out を送る。送らないと nanoPAD2 が Native のまま残り、他アプリで普段のノートが出なくなる。戻らなければ **USB を抜くか電源再投入**。

**Scene LED**（Native mode のみ）:

| LED | 意味 |
| --- | --- |
| Scene 1 | host 接続中（conn live） |
| Scene 2 | Deck auto ON |
| Scene 3 | tempo LOCK |
| Scene 4 | learn 中。エラー時は 500ms 点滅 |

**既定マップ**（Native。上下が逆ならパネルの「上下入替」）: 下段 8 パッド（Note 72–79 / ch 2）で slot 1–8、上段（Note 64–71）で cut、Scene ボタン（CC 57 / ch 16）でタップテンポ、X-Y タッチ（CC 11）でカーソル発火。X/Y 軸は未割り当て（learn で hue / interval などに）。Touch Scale の `92/82/B2` は無視。

ベロシティ cut は MIDI パネルの `cut ≥`（1–127）。空欄でオフ。強く叩いたら cut、弱ければ選択中 preset。

### 手札の保存

バンク（BASE + V1…V7）は **base Patch と bankSeed** だけを保存します。8 面そのものは持たず、同じ入力なら `buildSceneBank` が同じ手札を再生成します。

- **自動保存**: バンク / seed / トランジション / auto / カーソルが変わるたびに 500ms debounce で `localStorage` キー `seedshade-deck-banks-v1` の `current` を更新する（クラッシュ耐性）。Deck 起動時に `current` があれば **メイン窓の currentPatch を待たずに** 復元する。未保存なら従来どおり live から生成する
- **A〜H**: ツールバーの小ボタン。クリックで呼び出し、`Shift+クリック` で保存（上書き確認なし）。空は薄く表示。右クリック / 長押しで名前を編集。呼び出しはバンクを差し替えるだけで **pad は自動では叩かない**し **`seed:set` も送らない**（live の画は pad 1 などを押すまで変わらない）。menu の **seed を採用** を押すと `seed:set` が送られ、Settings.seed とメインの画の両方が作り直される
- **JSON**: `JSON copy` でいまのスナップショットをクリップボードへ。`menu` 内のテキストエリアに貼って `JSON paste`。別 PC・別ブラウザへ持てる
- **別 PC では画像が欠ける**: Patch は画像の hash 参照だけを持ち、ピクセルは同一オリジンの IndexedDB `seedshade-images` にある。別マシンへ JSON だけ持っていくとサンプラーは透明ダミーになる（スロットはラベルと detail で判別できる）
- **STALE**: 復元した base が現行 catalog で invalid（generatorVersion の更新など）。バンクはフォールバック（バリエーションが全部 BASE 相当）で出すので落ちない。`R` で live から取り直す
- **クリア**: menu 内の `clear current` → `confirm clear current`（2 段）。次回起動は live から生成する。A〜H は消さない

## 長時間のマイク運用と音声解析

内蔵マイクで音量差が大きい会場では、まず `?agc=1` で開き、マイクの許可とパネルの入力表示を確認します。小さい BGM と大きい曲の両方を流して `I` で推定値を確認し、投影前に `H` で閉じます。確認済みの環境なら `?agc=1&ui=hide` で起動できます。ブラウザや OS のスリープ、許可拒否、自動再生制限には事前の対処が必要です。

- **自動ゲイン（AGC）** は既存の手動調整を保つため既定 OFF。ブラウザのマイク補正は切ったまま、映像用に 1 秒ごとの RMS を約 −20 dBFS に近づけます。時定数は増幅 90 秒、減衰 20 秒、範囲は −18〜+24 dB。曲中の短いブレイクで一気に持ち上げず、持続する大音量には早めに追従します。周波数帯には dB で補正し、手動 **Gain** を最後のトリムとして使います。入力メーターと CLIP は補正前です。マイク側ですでに起きたクリップは直せません。
- **静かな会場** では、微小でほぼ一定の背景音からノイズゲートを調整します。ゲート以下では補正を保持し、動きは通常の約 5% に落ち着きます。無音が 4 秒続くと Auto-gacha と Deck の自動送り（秒・小節）を休止します。タップ、拍グリッド、手動操作、Timeline はそのまま使えます。メーターの `NO SIGNAL` は別の目安です。
- **入力の自己復帰** はトラックの終了・ミュート、AudioContext の中断、非有限値、全サンプルが 15 秒連続で厳密にゼロのときに働きます。再取得の間隔は 1、2、4、8、16、以後 30 秒。30 秒安定すると初期値に戻ります。手動停止で再試行も止まります。選択入力が消えると既定入力を使い、選択を保存したまま機器変更時と 30 秒ごとに復帰を確認します。デジタル無音を出す正常なループバックでも再取得が起こり得ます。

### RoomState の読み方

メイン窓の `I` または Bridge 接続中の `node scripts/vj-ctl.mjs state` で確認できます。`audio.input` の `phase`、`reason`、`attempt`、`retryInMs`、`fallback` が復帰状況です。`audio.silent` が自動送りの休止判定、`audio.agc` が設定、`audio.autoGain` が手動トリム前の補正倍率、`audio.gateDb` がゲートです。波形やデバイス ID は state に含めません。

`audio.room` は手動トリムと AGC をかける前の波形から 1 秒ごとに更新します。

- **音量**　直近 30 秒の平均パワーを dB に換算し、2 つの基準で 0〜1 に変換します。`venueEnergy`（画面上は `venue`）は直近 15 分の有音秒の第 20・第 90 パーセンタイルが基準です。`energy` はイベント全体での強さです。有音履歴が 60 秒たまったら、両端が外側に動くとすぐ記録し、内側には有音時に時定数 3 時間で追従します。強い曲が続くと `venue` が平常値に戻っても `energy` は高いままです。どちらも分布の幅は最低 12 dB です。`historySeconds` は直近 15 分の有音秒数、`trend` は 30 秒と 3 分の差（±12 dB で ±1）です。
- **拍**　低域・全帯域・高域のパワーの対数差から立ち上がりを検出します。`onsets` は最新 1 秒の打音数、`density` は直近 30 秒の密度（毎秒 4 回で 1）です。`groove` は 12 秒の窓で 1・2・4 拍の反復を調べ、30 秒で平均した規則性です。打音がまばらなら値を下げます。半テンポと倍テンポを許容し、手動 TAP や自走する拍グリッドは参照しません。`brightness` / `bassRatio` は高域 / 低域のパワー比です。内蔵マイクの低音が弱くても判定できるよう、低域比に下限は設けていません。

| `audio.room.mode` | 目安 |
| --- | --- |
| `OPEN` | 静か、または明瞭な拍や上昇がない |
| `WARM` | 30 秒平均が 3 分平均より 2.5 dB 以上高い |
| `GROOVE` | 毎秒 1.25 打以上、規則性 0.60 以上（維持は 0.30 以上）、長期上限からの音量低下が 8 dB 以内 |
| `PEAK` | 上記に加え、有音履歴 60 秒以上、毎秒 2 打以上、規則性 0.75 以上、`energy` 0.80 以上 |
| `INPUT_ERROR` | 入力異常。復帰を待つ |

`GROOVE`・`PEAK` への上昇は 60 秒、その他の通常の遷移は 30 秒かけて候補を確認します。最低滞在時間は 120 秒です。`PEAK` を抜けてから 5 分間は再突入を抑えます。ゲート以下が 15 秒続くと `OPEN` に戻ります。自動送り用の `silent` は従来どおり 4 秒で有効になります。入力異常は即時に反映し、復帰後は履歴を集め直します。

**ブレイク**　拍が規則的な区間で直近 2 秒の音量がその前の 30 秒より 9 dB 以上落ちると、モードを維持して `breakActive` が最大 20 秒間有効になります。元の音量の −5 dB 以内に戻った最初の更新だけ `breakEnded` が有効です。タイムアウトや入力断では明けの合図を出しません。Auto Director から切り替えの合図として参照できます。解析自体は recipe を選択したり setlist を進めたりしません。

### 録音で確認する

Node 24 で次を実行すると、1 秒ごとの RoomState と自動ゲイン（倍率と dB）を CSV に出します。

```bash
node scripts/analyze-wav.ts mix.wav > room.csv
```

RIFF/WAVE の PCM 8・16・24・32 bit と float 32・64 bit に対応します。チャンネルを平均して 60 fps 相当で読み、ブラウザと同じ 2048 サンプルの波形解析を通します。録音上の完全ゼロは休符として扱います。実際のマイクや描画フレーム間隔の影響は含みません。

実曲での評価はコーパスがある環境で個別に実行します。`pnpm test` には含みません。

```bash
node scripts/eval-room.ts "$AUDIO_CORPUS"
```

引数を省くと環境変数 `AUDIO_CORPUS` を使います。`genre/manifest.json` の各曲は独立に解析し、曲内の時間平均を各曲同じ重みで集計します。オンセット率は無音やイントロも含めた全曲の打音数 / 秒数で、タグ BPM の等倍・半分・倍のうち最も近い値からの誤差 20% 以内を目安とします。`event/event-clean.wav` と `event/event-mic.wav` はそれぞれ通しで解析します。`event/timeline.json` の同じラベルが連続する範囲を 1 区間とし、ダンス系の滞在率だけ冒頭 120 秒を除きます。無音中のモード遷移は 1 回まで、再開後 30 秒は `PEAK` なしで判定します。基準未達なら終了コード 1 を返します。

## Auto Director（無人運転）

内蔵マイクを使い、イベントの流れに合わせてメイン窓だけで recipe を選びます。既定は OFF です。メイン窓の **Auto Director** トグル、`A`、または起動 URL の `director=1` で有効にできます。

1. 前日に Node 24 で `pnpm build` を実行します。ビルドの最初に `pnpm vj:bake` が走り、現行 catalog から recipe を生成します。`pnpm dev` でも起動時に生成します。
2. 当日は本番 PC で `pnpm preview` を起動し、表示されたローカル URL に `?director=1&plan=evening&agc=1&ui=hide` を付けます。外部回線なしで使えます。
3. `H` でパネルを出し、入力が内蔵マイクの `live` になっているかを確認します。途中で止まっていたらマイクを許可し、**Click to start audio** を押します。`I` で phase、選んだ recipe、次の候補3本とスコア、手動休止と小節待ちを確認できます。投影はメイン窓を16:9の出力先に移して `F` で全画面にし、`H` でパネルを隠します。スリープや画面オフは事前に解除します。
4. 終演後は **判断ログ JSON** を押すと、日時、開始からの秒数、phase、recipe、選択理由を含む直近1,000件をダウンロードできます。運転中の状態は Bridge 接続中に `node scripts/vj-ctl.mjs state` の `director` でも確認できます。

`plan=evening` は漂ウ水 → 日常・街並み → 夜・グルーヴ → 熱量・都市 → 余韻の6時間半です。開始時刻は Director を ON にした時点で、OFF から再び ON にすると最初の phase に戻ります。手動での休止中も台本の時間は進みます。予定時間を超えると最後の phase が続きます。台本を省略すると全 recipe が候補になります。

通常の無音では現在の Patch を維持します。入力異常が15秒続くと穏やかな候補へ退避します。Director が ON の間は Auto-gacha と Deck の自動送りが休止します。手動のポン出し、ガチャ、Patch 送信などで画が変わると、最後の操作から5分後に自動選択を再開します。

台本を作るには `recipes/plans/evening.json` を参考にします。`phases` は0分から `durationMin` まで続け、`pool` に recipe 名か `setlist:<id>` を指定します。setlist は地と図の recipe を候補に展開します。`energyBias` はその時間帯の好みを強め・弱めに寄せる任意の加算値です。`fallback` には `director.safe` が有効な recipe を指定します。recipe と台本を編集したら再ビルドします。

## テンポ同期（BPM 検出）

入力音声からリアルタイムに BPM を推定し、ビートグリッドを生成してパルスや自動ガチャを音楽の拍に合わせます。パネルの **Tempo** セクションに現在の BPM とステータスチップ、拍位置を示す 4 つのドット（1 拍目＝ダウンビートを強調）が表示されます。

- **自動検出**: 低域（バス）のオンセットから自己相関で BPM を推定します。**四つ打ち（キックが規則的な曲）に強く**、ロックまでは**数秒**かかります。検出が安定すると `LOCK`、探索中は `SEARCH…` と表示されます。
- **フリーホイール**: 一度ロックすればビートグリッドは自走するので、**ブレイク中（無音区間）でも拍を刻み続けます**。曲が戻ると位相を緩やかに再同期します。
- **TAP / ×2 / ÷2 / AUTO ボタン**:
  - **TAP**: ボタン（またはキーボードの `T`）を曲に合わせて 2 回以上叩くと、その間隔から手動で BPM を設定します（`TAP` 表示）。音声が止まっていても手動テンポでグリッドが回ります。
  - **×2 / ÷2**: テンポを倍 / 半分にします（0.25〜4 倍の範囲）。ハーフタイム / ダブルタイムの曲に合わせるときに便利です。
  - **AUTO**: 自動検出に戻します（倍率も 1× にリセット）。
- **N バーごと自動ガチャ**: **🎲 Auto-gacha** を On にすると、指定した小節数（4 拍 = 1 小節、1〜512 小節）ごとに look gacha のシードを自動で引き直します。BPM の値が出ている間だけ進みます。入力停止中や無音が 4 秒続いたときは休止し、復帰時に小節を数え直します。

> 検出は低域のオンセットを手がかりにするため、キックのはっきりした 4 つ打ち系で最も安定します。ビートが取りづらいジャンルでは **TAP** で手動設定するのが確実です。

## URL パラメータ

`?key=value` 形式で起動時の設定を上書きできます（localStorage より優先）。

| パラメータ | 例 | 説明 |
| --- | --- | --- |
| `bg` | `bg=transparent` | 背景（`black` / `transparent`） |
| `ui` | `ui=hide` | コントロールパネルを最初から非表示にする（OBS 用） |
| `gain` | `gain=2` | 映像の反応の手動トリム（0.5 – 4） |
| `agc` | `agc=1` | 自動ゲインを有効化（`0` で無効、既定は無効） |
| `director` | `director=1` | Auto Director を有効化（`0` で無効、既定は無効） |
| `plan` | `plan=evening` | Auto Director の台本（省略時は全 recipe） |
| `autogacha` | `autogacha=1` | N バーごとの自動ガチャを ON にする（`1` / `true`） |
| `gachabars` | `gachabars=32` | 自動ガチャの間隔（1 – 512 小節） |
| `hue` | `hue=200` | 色相を固定（0 – 360、指定すると hue 固定モードになる） |
| `seed` | `seed=neon-tiger-042` | look gacha のシード（見た目の個性を決める文字列。最大 64 文字） |
| `device` | `device=<deviceId>` | 入力デバイス id を指定 |
| `mirror` | `mirror=1` | 中継に表示専用（mirror）として接続する。`room` または `bridge` と併用。応答は返さず同じコマンドを映像に反映するだけ |
| `deck` | `deck=1` | Scene Deck 窓として開く（`1` / `true`）。Audio / Renderer は起動しない |

例: 透過背景・パネル非表示・ゲイン 2 で起動

```
http://localhost:5173/?bg=transparent&ui=hide&gain=2
```

複数台の端末に同じ映像を出したいときは、1 台を通常の synth（`room` / `bridge` のみ）として接続し、残りを `mirror=1` 付きで開きます。mirror は表示専用で何台でも接続でき、中継からのコマンドを映像に反映するだけで応答は返しません。

## OBS ブラウザソースとして使う

1. OBS で **ソース → 追加 → ブラウザ** を選びます。
2. **URL** に上記の URL パラメータ付きアドレスを入力します。オーバーレイ用途では透過＋パネル非表示が便利です:

   ```
   http://localhost:5173/?bg=transparent&ui=hide
   ```

   （`pnpm build` 後に `pnpm preview` やホスティング先の URL を使ってもかまいません。）
3. **幅 / 高さ** を出力解像度に合わせます（例: 1920 × 1080）。
4. `bg=transparent` を付けておけばキャンバスは透過のままなので、他のソースの上に重ねられます。

### デスクトップ音声（曲）に反応させたい場合

ブラウザの「マイク入力」はマイクの音しか拾いません。BGM や DAW の音に反応させるには、**ループバック（仮想オーディオ）デバイス**を入力に選びます。

- **Windows**: [VB-CABLE](https://vb-audio.com/Cable/) などの仮想オーディオデバイスを入れ、再生先を CABLE Input に、本ツールの Input device を **CABLE Output** に設定します。
- **macOS**: [BlackHole](https://existential.audio/blackhole/) や Loopback を使い、同様に仮想デバイスを入力に選びます。
- **Linux (PulseAudio / PipeWire)**: 出力デバイスの **Monitor**（例: `Monitor of ...`）を Input device に選ぶとデスクトップ音声を取り込めます。

> OBS のブラウザソース自体は、ページ内で `getUserMedia` を使う本ツールでは「ページの音声を OBS で制御」設定とは無関係です。音声解析はあくまでページ側（ブラウザ）で行われます。OBS のブラウザソース内で `getUserMedia` を使う場合、OBS / OS 側でマイク（仮想デバイス）アクセスが許可されている必要があります。

## ビルド

```bash
pnpm build     # recipe を bake し、型チェックと Vite ビルドを実行
pnpm preview   # ビルド成果物をローカルで確認
```

`dist/` に静的ファイルが出力されるので、任意の静的ホスティングに配置できます。

## 開発ツール

Semantic Synth の VisualPatch（JSON）を送信前にローカルで検証する CLI を同梱しています。CLI から操縦・自動化する経路もあります: `scripts/vj-ctl.mjs` は 1 コマンドずつ叩く低レベル CLI、`scripts/vj-set.mjs` は本番用のセット（複数シーン）を Timeline に "cue" として仕込み、演奏中に手で進める高レベル CLI です。使い方の全体は `.claude/skills/vj-director/SKILL.md` を参照してください。

### vj:validate

```bash
pnpm vj:validate patch.json
```

`src/synth/validate.ts` / `src/synth/cost.ts` を Vite の SSR モジュールローダーで直接実行するので、検証ルールの複製はありません。

### オフライン Patch プレビュー（`vj:preview`）

LLM / 人間のディレクターが GLSL を読んで見た目を**推測**する代わりに、Patch をローカル GPU で描いて PNG にする CLI です。bridge や本番シーンには繋ぎません（`measure:coverage` と同じヘッドレス Chromium 経路）。

```bash
# カタログ全 Generator のコンタクトシート（いちばん使う）
pnpm vj:preview --contact-sheet artifacts/contact-sheet.png

# seed から derive した Patch のフィルムストリップ（複数時刻）
pnpm vj:preview --seed take-1 artifacts/seed.png

# 手書き / 生成した VisualPatch JSON
pnpm vj:preview path/to/patch.json artifacts/patch.png

# 1 パラメータを min..max で横並びスイープ
pnpm vj:preview --sweep gamma.curve artifacts/sweep.png
```

- ヘッドレス Chromium が必要です。`nix develop` に入ると `CHROMIUM_BIN` が通ります（Playwright は単体では `CHROMIUM_BIN` を読まないので、ハーネス側が `launch()` に渡しています）。
- source 以外のソロ描画は coverage 測定と同じく基準 source `grid` の上に載せます（`mod_coord` だけ source より前）。パラメータはカタログの default です。
- 用途の中心は**コンタクトシートでカタログを目で見てから** Patch を組むこと。GLSL を先に読まない。

### recipe（`vj-recipe.mjs`）— ムード + seed + tweaks を JSON で持ち回る

`src/synth/validate.ts` は `VisualOperator` の `generatorVersion` が catalog の現行 version と厳密に一致することを要求し、catalog は各 generator の最新版しか保持しません。そのため生の Patch JSON をそのままリポジトリに置くと、generator の version が上がった瞬間に静かに壊れてしまいます。**recipe**（`recipes/*.json`）はこの問題を避けるため、Patch そのものではなく「ムード語 + seed（`vj-gen.mjs` へ渡す）+ 差分トークン列（`vj-tweak.mjs` 形式）」という作り直し可能な指示書だけを保存します。小さくて diff しやすく、catalog がどれだけ変わっても現行 catalog に対して作り直せます。

- `recipes/*.json` … 個々の recipe（`{ name, mood, seed, tweaks, notes, director? }`）
- `recipes/setlists/*.json` … 複数の recipe を時間軸に並べたセットリスト。Director は候補の集合として使います。
- `recipes/plans/*.json` … Auto Director の時間帯と候補プール。
- [Auto Director の実装・評価報告](recipes/DIRECTOR-REPORT.md) に、36本のメタデータの根拠と録音での評価結果があります。

```bash
# 一覧表示（通信なし）
node scripts/vj-recipe.mjs list

# 中身を見る（通信なし）
node scripts/vj-recipe.mjs show humid-qilou-night

# mood+seed から作り直し、tweaks を重ねた draft を確認する（送信しない）
node scripts/vj-recipe.mjs apply humid-qilou-night --url wss://example.workers.dev/room/xxxx --dry-run

# 検証を通ったら送る
node scripts/vj-recipe.mjs apply humid-qilou-night --url wss://example.workers.dev/room/xxxx
```
