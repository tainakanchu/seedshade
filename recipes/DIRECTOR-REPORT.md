# Auto Director 実装・評価報告

## (a) 変更内容

| ファイル | 役割 |
| --- | --- |
| scripts/vj-bake.mjs、scripts/vj-gen.mjs、scripts/vj-recipe.mjs、package.json | Node 24 で現行の Generator catalog を読み、既存 CLI と同じ生成・tweaks を適用。開発サーバーの起動時と本番ビルドの前に実行 |
| src/director/schema.ts、src/director/library.ts | recipe と台本のスキーマ。現行バージョンと描画予算を既存の Patch ゲートで確認し、不適合を警告して除外 |
| recipes/*.json、recipes/plans/evening.json | 36本のメタデータと、390分のサンプル台本 |
| src/director/core.ts、src/director/runtime.ts | 純関数の選択と、メイン窓の描画フレームからの発火。Renderer と React の UI から切り分け |
| src/App.tsx、src/ui/ControlPanel.tsx、src/synth/control.ts、src/scenes/semanticSynth.ts、src/deck/ | トグル、ショートカット、デバッグ表示、CLI の状態表示、手動優先、既存の自動送りの停止、slow 遷移 |
| src/director/log.ts、scripts/sim-director.ts | 日時と経過秒を含む直近1,000件の JSON ログ。音声 CSV で同じコアを実行 |
| src/director/core.test.ts、scripts/vj-bake.test.mjs、src/deck/host.test.ts、src/synth/control.test.ts | コア、生成物の検証、Deck と手動操作の競合のテスト |
| README.md、website/src/content/docs/live/auto-director.md、website/src/content/docs/reference/ | 会場での起動・確認・ログの持ち帰り方 |

生成した Patch は `src/director/baked.generated.json` に置き、ビルドに同梱します。版管理する原本は従来の recipe です。既存の setlist は実際には6本あり、サンプルは「環島メモリー」を除く5本を使います。「環島メモリー」も独自台本の候補として参照できます。

## (b) 設計判断と定数

| 項目 | 設定と根拠 |
| --- | --- |
| 音の強さ | イベント全体の energy 50%、会場内の venueEnergy 14%、groove 22%、density 10%、brightness 4%。高域は 0.15 で頭打ち。反復の推定を外しても別の特徴が残るよう配分 |
| モード | GROOVE は +0.012、PEAK は +0.024。離散モードの切り替わりだけでは画を替えない |
| 初動と安定化 | room.energy はイベント全体の音量幅に対する位置で、開始直後は幅が狭く静かな曲でも0.8〜0.9になる。そこで有音（無音・入力異常を除く）で聴いた累計秒を数え、重み (累計/2400秒)² で開幕の想定0.25から観測値へ移す。20分で約0.25、40分で観測値のみ。1回の観測で数えるのは5秒までで、イベント中は戻さない。有音履歴が30秒未満なら phase 内の safe を優先。20秒の平滑化を追加し、無音と入力異常は平滑化の履歴をリセット |
| 候補スコア | energy と groove の範囲外への距離と範囲中心への距離を使用。直近4種を 0.20 / 0.12 / 0.07 / 0.03 減点。seed 付きの小さな加点で近い候補を散らす |
| 地 | 最低180秒、最大600秒を目安にする。音の強さを理由に早めるには、今の地との距離が0.20超かつ別候補で0.08超改善。別候補が少ないときに頻繁に替わることを抑える |
| 図 | 約60〜120秒、挿入間隔は最低20分。相性と地への戻り枠を確保してから挿入 |
| 細部 | 地が続くときは210秒ごとを目安に、Deck の弱い変化 V1 を原画から生成。Generator の ID・版・順・seed を保持。直後の45秒は地の切り替えを見送り、変更直後の連続遷移を避ける |
| タイミング | 約1秒ごとに判断。発火可能なら `breakEnded`、次にロック中の小節頭、ロックなしでは秒。既存の slow を使い、トポロジ変更時は4秒のフェード。入力異常時は秒で退避 |
| 安全と優先順位 | 無音では新規遷移を止める。入力異常は15秒後に一度退避。手動操作は5分間優先。直近1時間で20回まで。退避用に1枠取り、残り4枠以下では細部変更を見送る。無音・休止・回数上限・Timeline ロック中は滞在時間の目安を超え得る |
| 画面の維持 | 保存した recipe の見た目を基準に、Director 用だけ5本から全画面を消し得る gate を除去。2本から音量などで欠落を増やす dropout.amount への変調を除去。変更後も既存のゲートで検証 |

### サンプル台本

| 経過分 | phase | ベースの setlist | energyBias |
| --- | --- | --- | ---: |
| 0–60 | 漂ウ水 | set-tadayou-water | −0.12 |
| 60–135 | 日常・街並み | set-buffet-ocha | −0.05 |
| 135–225 | 夜・グルーヴ | set-asian-syndrome | 0 |
| 225–330 | 熱量・都市 | set-hard-house-bar | +0.05 |
| 330–390 | 余韻 | set-rnb-chill-after | −0.10 |

setlist の各 layer を候補に展開します。台本の予定時刻に合わせた個別キューは手動の setlist 運用で扱います。日常・街並みには環島・移動と勢いのある街並みの recipe を補い、熱量・都市には DnB の2本を追加しました。390分以降は余韻を継続します。

## (c) 36本のメタデータと推定根拠

0〜1 の範囲は候補の適性です。setlist の `energyArc` と地・図の配置を手掛かりに、setlist が重なる recipe は範囲を広めにしました。mood、notes、動きの速度や色の強さも参照しています。重みはすべて既定値1です。

| Recipe | energy | groove | 役割 | safe | 目安にした記述・設定 |
| --- | --- | --- | --- | --- | --- |
| `ambient-harbor-black` | 0.00–0.20 | 0.00–0.35 | both | — | 港の最静部。明度22と周期8の引き波。水の終盤と環島の図に共通 |
| `ambient-sumi-breath` | 0.03–0.24 | 0.00–0.40 | both | — | 単色の墨、彩度6。余韻の最後に入る間奏を地にも使用 |
| `andor-floaty-stage` | 0.15–0.40 | 0.05–0.45 | figure | — | 水の図。明るい金箔の輝きは弱く、短い浮遊感 |
| `asian-syndrome-groove` | 0.50–0.80 | 0.42–0.95 | ground | — | アジアの中盤の地。三層の視差とハウス、ネオンは控えめ |
| `break-humidity-hold` | 0.05–0.30 | 0.00–0.50 | both | — | 間をつなぐ湿気の図。開口0.15で暗部の密度を保つ |
| `buffet-curry-chaos` | 0.40–0.68 | 0.25–0.80 | figure | — | お茶会の山。花布の切り替え0.22と液晶のにぎわい |
| `buffet-tea-afternoon` | 0.15–0.42 | 0.05–0.55 | ground | — | 開場の明るい麻の葉。蛍光灯の揺れ0.05 |
| `bus-jacquard-day` | 0.22–0.52 | 0.12–0.65 | both | — | 昼の花布。切り替え0.12でお茶会の地とアジアの図を兼用 |
| `crt-broadcast-ghost` | 0.20–0.46 | 0.10–0.65 | both | — | 走査線の残像。余韻の地とハウス後半の図に共通 |
| `dawn-afterhours-road` | 0.05–0.28 | 0.00–0.42 | both | ✓ | 彩度20の帰路。道路0.08と線路0.12が緩やかで終幕向き |
| `dnb-macroblock-break` | 0.42–0.72 | 0.30–0.88 | figure | — | DnBの落ち込み用。速度を落としたブロックと走査線を短く |
| `dnb-tunnel-draft` | 0.77–1.00 | 0.42–1.00 | ground | — | トンネルの牽引0.55で推進。反復の取りこぼしを考えてgroove下限を緩めた |
| `doors-pre-silence` | 0.00–0.20 | 0.00–0.33 | ground | — | お茶会の冒頭。ガンマ1.4でほぼ黒のため退避先から外した |
| `fluorescent-domestic` | 0.10–0.34 | 0.00–0.48 | ground | — | お茶会終盤の白い窓。低彩度で揺れ0.12 |
| `freezer-cyan-konbini` | 0.15–0.40 | 0.05–0.52 | figure | — | 余韻中盤の寒色。扇の回転0.08でMC向き |
| `grille-afternoon` | 0.14–0.42 | 0.05–0.58 | ground | ✓ | 彩度14の格子。長時間背景にできるとの注記と二つの地での採用 |
| `hard-house-skeleton` | 0.64–0.94 | 0.45–1.00 | ground | — | ハウスの山の地。梁のスクロールと四対称で強い拍に追従 |
| `hard-house-viaduct` | 0.38–0.69 | 0.30–0.90 | ground | — | ハウスの前後をつなぐ地。低彩度でドリフト0.15 |
| `huandao-climb` | 0.20–0.47 | 0.10–0.60 | ground | — | 環島冒頭の登坂。蛇行0.45でゆっくり進む |
| `humid-qilou-night` | 0.18–0.45 | 0.08–0.60 | both | — | アジア開幕の騎楼と環島の図。低明度と強めのガンマ |
| `mandopop-soft-pink` | 0.18–0.44 | 0.08–0.62 | both | — | 余韻の地と水の図。花弁の揺れ0.2と甘い低彩度 |
| `minidv-faded-memory` | 0.12–0.38 | 0.00–0.50 | figure | — | 複数セットの記憶の断片。退色と弱い粒子 |
| `night-market-curtain` | 0.24–0.52 | 0.15–0.68 | figure | — | 水と環島の図。短い揺れと明度18の赤い雨 |
| `nora-lofi-transit` | 0.27–0.55 | 0.15–0.70 | ground | — | バーコードに弱いテープ揺れ。低彩度の移動風景 |
| `pa-carpet-backstage` | 0.12–0.38 | 0.05–0.58 | ground | — | ハウス導入の床。彩度12の硬い格子 |
| `peak-temple-led` | 0.75–1.00 | 0.50–1.00 | figure | — | 二つの山場専用。彩度68とLEDのため短い図に限定 |
| `rnb-karaoke-after` | 0.30–0.57 | 0.25–0.76 | figure | — | アジア後半と余韻の図。液晶の強度0.35で残光を足す |
| `rnb-late-intimate` | 0.24–0.49 | 0.22–0.77 | both | — | バーの地とお茶会後半の図。弱い揺れと緩い拍 |
| `scooter-slip-humid` | 0.53–0.83 | 0.32–0.92 | ground | — | アジアの山の地。5台の流れと牽引0.4 |
| `shanghai-edge-prep` | 0.46–0.77 | 0.25–0.87 | ground | — | ハウス後半の高架。四層の視差と街灯の霞 |
| `sodium-wet-road` | 0.22–0.51 | 0.10–0.68 | both | — | 環島・アジアの地とハウスの図。道路速度0.15と雨 |
| `summer-coast-refresh` | 0.23–0.52 | 0.10–0.63 | ground | — | 水の前半と環島の下り。明るい青海波と周期6の引き波 |
| `tadayou-open` | 0.07–0.32 | 0.00–0.43 | ground | ✓ | 水の開幕。明度48と周期8の綱、速度固定の推奨あり |
| `tadayou-sway-floor` | 0.30–0.57 | 0.20–0.76 | ground | — | 水の山。カーテンの長い揺れを反復に合わせる |
| `taidong-market-dusk` | 0.38–0.65 | 0.24–0.79 | figure | — | アジアと環島の市集。彩度58の看板を短く |
| `typhoon-edge` | 0.52–0.86 | 0.23–0.90 | both | — | 環島の山とハウスの図。突風と剪断、強度を上げすぎない |

## (d) シミュレーション

指定の `event-mic.wav`（128.6分）は読み取りのみ。区間ラベルは `timeline.json` の連続する同名区間をまとめました。平均 energy は選ばれた recipe の範囲中央値を、その区間での表示時間で重み付けした値です。細部の引き直しは recipe が同じなので平均を変えません。CSV にテンポグリッドは無いため、発火は秒とブレイク明けで評価しました。seed は既定の `neon-prism-001` です。

```bash
pnpm vj:bake
node scripts/analyze-wav.ts /home/tainakanchu/work/seedshade-audio-corpus/event/event-mic.wav > /tmp/seedshade-auto-event.csv
node scripts/sim-director.ts /tmp/seedshade-auto-event.csv > /tmp/seedshade-auto-all.csv
node scripts/sim-director.ts /tmp/seedshade-auto-event.csv --plan evening > /tmp/seedshade-auto-evening.csv
```

| 区間（分） | ラベル | 台本なし 平均 energy | evening 平均 energy | 台本なしの表示順 | evening の表示順 |
| --- | --- | ---: | ---: | --- | --- |
| 0.00–22.14 | Ambient | 0.240 | 0.167 | dawn-afterhours-road → buffet-tea-afternoon → fluorescent-domestic → rnb-late-intimate → fluorescent-domestic | dawn-afterhours-road → break-humidity-hold → ambient-harbor-black → mandopop-soft-pink → ambient-harbor-black |
| 22.14–29.30 | PostRock | 0.220 | 0.215 | fluorescent-domestic | ambient-harbor-black → tadayou-sway-floor |
| 29.30–44.63 | J-POP | 0.591 | 0.408 | fluorescent-domestic → nora-lofi-transit → shanghai-edge-prep → hard-house-skeleton → typhoon-edge | tadayou-sway-floor → summer-coast-refresh → tadayou-sway-floor → night-market-curtain |
| 44.63–60.28 | House | 0.793 | 0.404 | typhoon-edge → hard-house-skeleton → hard-house-viaduct → dnb-tunnel-draft | night-market-curtain → tadayou-sway-floor → summer-coast-refresh → scooter-slip-humid |
| 60.28–70.51 | Trance | 0.702 | 0.664 | dnb-tunnel-draft → scooter-slip-humid → peak-temple-led → scooter-slip-humid | scooter-slip-humid → buffet-curry-chaos → scooter-slip-humid |
| 70.51–88.17 | DnB | 0.743 | 0.607 | scooter-slip-humid → hard-house-skeleton → shanghai-edge-prep → peak-temple-led → shanghai-edge-prep | scooter-slip-humid → asian-syndrome-groove → nora-lofi-transit → scooter-slip-humid → buffet-curry-chaos → scooter-slip-humid |
| 88.17–103.12 | Hardcore | 0.847 | 0.663 | shanghai-edge-prep → dnb-tunnel-draft → hard-house-skeleton → dnb-tunnel-draft | scooter-slip-humid → asian-syndrome-groove → scooter-slip-humid → asian-syndrome-groove |
| 103.12–104.12 | SILENCE | 0.885 | 0.650 | dnb-tunnel-draft | asian-syndrome-groove |
| 104.12–119.38 | R&B | 0.366 | 0.280 | dnb-tunnel-draft → ambient-sumi-breath → night-market-curtain → ambient-sumi-breath → hard-house-viaduct | asian-syndrome-groove → doors-pre-silence → mandopop-soft-pink → doors-pre-silence → nora-lofi-transit |
| 119.38–125.23 | Jazz | 0.419 | 0.359 | hard-house-viaduct → rnb-late-intimate | nora-lofi-transit → huandao-climb |
| 125.23–128.60 | Ambient | 0.151 | 0.176 | rnb-late-intimate → doors-pre-silence | huandao-climb → doors-pre-silence |

| 集計 | 台本なし | evening |
| --- | ---: | ---: |
| Recipe の選択・変更（初回を含む） | 28（13.06回/時） | 28（13.06回/時） |
| 細部の変更 | 10 | 10 |
| 合計 | 38（17.73回/時） | 38（17.73回/時） |
| 任意の直近60分の最大 | 19 | 19 |
| 無音区間（103.12〜104.12分）の変更 | 0 | 0 |

台本なしの開幕 Ambient は中央値0.37以下の recipe だけで、PostRock まで静かな画が続きます。立ち上がりの補正がない版では、この区間で `doors-pre-silence`（0.100）と `typhoon-edge`（0.690）・`scooter-slip-humid`（0.680）を3分ごとに行き来し、PostRock で `dnb-tunnel-draft`（0.885）も出ていました。J-POP で0.41から0.79へ上がり、House 以降は `dnb-tunnel-draft`、`peak-temple-led`（0.875）、`hard-house-skeleton`（0.790）が中心です。R&B と Jazz は平均0.42以下、終盤 Ambient は0.15付近に戻ります。台本ありでは、録音中に「漂ウ水」と「日常・街並み」までが動作します。DnB と Hardcore は中〜高 energy の街並みが中心で、DnB 専用の候補を含む「熱量・都市」は録音の範囲外です。

補足として合成の特徴量で7時間分を進め、5 phase すべてで recipe を選び、390分以降も余韻 phase が続くことを確認しました。合成入力では recipe の選択・変更が66回、細部を含めた直近60分の最大は18回でした。

## (e) 実機で確認すること

- 立ち上がりの約40分は音の強さを控えめに見ます。17〜47分の単独の DJ ミックス（ダンス中心）4本では、台本なしでも中央値0.65以上の recipe は出ず、最高は0.28〜0.57でした。大きな音から始まる会場では、開幕 phase の候補や `energyBias` で補います。
- テンポの倍半分取りや、実際の音楽の小節頭とテンポグリッドのずれは CSV から確認できません。フェード開始が会場の音に合うかを短いリハーサルで確認します。
- ブラウザのマイク入力がデジタルの完全ゼロになると、既存の AudioCapture が15秒で入力異常として扱います。長い休符で想定外の退避をしないか、ミュート・切断・復帰を含めて実機で試します。
- Chromium では全36本を描画し、退避用の3本は無音テクスチャと合成音テクスチャの両方で非一様な画が出ることを確認しました。暗い画の視認性、クロスフェード中の負荷、発熱や省電力設定を含む6〜7時間の連続投影は本番 PC と16:9のプロジェクターで確認します。
