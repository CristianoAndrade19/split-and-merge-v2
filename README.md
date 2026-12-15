# Split & Merge Studio — v4.1.1

Editor local de composição Corpo + Face, com recorte compartilhado, alinhamento, refinamento por IA externa e acabamento de borda, textura e pele. Usa HTML, CSS e JavaScript, sem framework ou bundler. O aplicativo não depende de Node.js ou Python para funcionar; essas ferramentas são usadas nos testes.

A versão 4.1.1 suaviza a transição de pele já no recorte da etapa 3. O editor preserva os originais enquanto edita cópias menores, exporta projetos completos e PNG em alta resolução, mantém versões recuperáveis e reutiliza dados de processamento. Os modelos MediaPipe estão incluídos localmente, com versões e integridade verificadas.

## Executar

### Windows e celular na mesma rede

Execute `abrir_app.bat` ou:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\server.ps1
```

O servidor procura uma porta livre a partir de `8765` e mostra as URLs local e da rede. Mantenha o processo aberto. No celular, abra a URL da rede e use **Configurações → Projeto, desempenho e acesso offline → Parear** com o PIN de oito dígitos exibido no computador.

O pareamento autoriza as APIs que listam pastas, salvam imagens ou abrem a pasta de exportação no computador. A sessão dura até oito horas e está vinculada ao cliente e à origem; tentativas repetidas de PIN incorreto são limitadas. O acesso local por loopback já é autorizado. Os arquivos públicos do aplicativo continuam acessíveis na rede sem PIN. As APIs também verificam Host, Origin e cabeçalhos próprios, e restringem os caminhos de arquivo a `data/`. O PIN não adiciona criptografia ao HTTP da rede.

### Aplicativo Windows

Abra `SplitAndMergeStudio.exe`. O launcher incorpora os ativos e os modelos, inicia um servidor em loopback e abre Chrome, Edge ou Brave instalado, com alternativa no navegador padrão. Requer Windows com .NET Framework e navegador compatível; não incorpora um runtime Chromium próprio.

A origem normal é fixa: `http://127.0.0.1:8766/`. Se a porta estiver ocupada, o launcher informa o erro para preservar a origem do histórico. `--port=N` e `--headless-server` estão disponíveis para desenvolvimento. O servidor PowerShell é a opção para acesso pela rede; o launcher atende somente o computador local.

As exportações pela API ficam em `data/` ao lado do executável. Se essa pasta não permitir escrita, o launcher utiliza `%LOCALAPPDATA%\SplitAndMergeStudio\data`. Falhas de inicialização são registradas em `%LOCALAPPDATA%\SplitAndMergeStudio\startup.log`; no modo headless, o log fica ao lado do executável.

Para atualizar o executável após modificar os fontes:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\build_exe.ps1
```

O build usa o compilador C# do .NET Framework, verifica os modelos locais, atualiza o manifesto de integridade e incorpora os arquivos web. Recompile depois de alterar HTML, CSS, JavaScript, prompts ou recursos. Os modelos grandes são servidos a partir dos recursos incorporados sem manter uma cópia integral de todos eles no cache de memória do servidor.

### Hospedagem estática

Sirva a pasta completa em HTTP(S), incluindo `assets/vendor/`. As APIs `/api/*` são opcionais; downloads e compartilhamento pelo navegador continuam disponíveis sem servidor Windows. Abrir `index.html` como arquivo local limita Worker, módulos, PWA, clipboard e persistência conforme o navegador; prefira HTTP(S).

## Fluxo de trabalho

| Etapa | Recursos |
| --- | --- |
| **1 — Corpo** | Importação, clipboard e arraste; corte entre bordas, laço, pincel de máscara, rosto isolado e segmentação local. Lupa, suavização e inversão Face/Corpo. |
| **2 — Face** | Encaixe proporcional com padding transparente; posição, escala, rotação, espelhamento, densidade de textura, sobreposição, A/B e calibração por olhos ou landmarks. |
| **3 — Bordas** | Transição de pele automática, expansão, erosão ou região personalizada. Exportação da face com bordas e do corpo complementar em quadro completo ou recorte. |
| **4 — Retorno da IA** | Importação do refinamento externo e alinhamento no quadro ou na região recortada. A detecção automática de enquadramento é uma heurística; confira a posição. |
| **5 — Fusão** | Corte exato, feather, multiband, Poisson aproximado, LAB, luminância/croma e transição adaptativa; proteção do núcleo facial e comparação. |
| **5.5 — Detalhes** | Grão, nitidez/foco, iluminação 2D, dominante de cor e pincel de restauração do original. |
| **6 — Pele** | Oklab com transporte ótimo, curvas CDF, modelo de cor melanina/hemoglobina, zonas tonais e harmonização espacial; amostras manuais, subtom e comparação. |

A imagem corporal define o documento. Máscaras complementares orientam o recorte; fusão e harmonização modificam as regiões escolhidas. O ajuste mútuo de pele também pode alterar o lado corporal da borda. Amostras manuais respeitam a região de face/corpo e não contam duas vezes os pixels de áreas sobrepostas. A proteção de traços mantém excluídos os pixels que o seletor identificou com peso zero, mesmo durante a suavização da máscara.

O refinamento generativo é externo: copie o PNG e o prompt para o serviço escolhido e importe o resultado. Os prompts de `js/prompts.js` devem coincidir com `prompt_original_hair.txt` e `prompt_reference_hair.txt`.

### Preparar o recorte para outro aplicativo

1. Na etapa 3, mantenha **Transição de pele → Automática**. Deixe uma margem de corpo além da linha do corte original com a expansão ou o laço.
2. Clique em **Ver recorte sem guias** e aproxime o pescoço e o colo. Use **Ampla** para distribuir a correção por uma faixa maior ou **Curta** se o corte estiver perto de cabelo, roupa ou acessórios. **Desligada** recupera a união exata. A preferência fica salva no projeto.
3. Marque **Recorte Focado**. Em **Face + Bordas**, clique em **Salvar** ou **Copiar**. O atalho de cópia na etapa 4 usa o mesmo recorte. Ao trocar a transição após um refinamento externo, exporte novamente e reimporte o novo resultado.

O editor estima a diferença local de luminosidade e cor em Oklab nos dois lados do corte original. Inspirado na [fusão em múltiplas escalas de Burt e Adelson](https://ai.stanford.edu/~kosecka/burt-adelson-spline83.pdf), suaviza a correção em escalas crescentes para preservar a textura. O ajuste diminui em direção ao interior da face, mantendo intactos o lado do corpo, a máscara e a transparência. A estimativa depende das cores locais e pode confundir materiais de cor semelhante ou deixar trechos sem ajuste sob luz muito colorida. Mudar apenas a expansão reaproveita a composição.

## Resolução de edição e exportação

Novas importações usam, por padrão, cópias de edição com até **2048 px no maior lado no desktop** e **1440 px no modo mobile**. As configurações permitem alterar esses limites; a mudança vale para próximas importações. Uma janela estreita de desktop também pode ativar o modo de memória reduzida.

Os bytes originais importados são preservados separadamente das cópias de edição, inclusive ao salvar o projeto. As prévias de interação podem ser ainda menores e adaptam sua resolução aos tempos medidos. O resultado de edição é recalculado ao terminar o ajuste.

Em **Projeto → Preparar PNG em alta resolução**, escolha o original preservado ou limite de 4096, 2048 ou 1440 px. A exportação refaz a composição a partir dos originais disponíveis, aplicando os alinhamentos, máscaras e ajustes até a etapa atual, a partir da fusão. Polígonos são rasterizados novamente; máscaras pintadas são redimensionadas. O PNG pronto aparece no menu para baixar ou compartilhar. Os botões usuais de clipboard/exportação das etapas continuam usando os resultados de edição.

A exportação verifica uma estimativa de memória antes de começar e pode pedir uma resolução menor. O navegador também impõe limites de canvas e codificação. Projetos antigos que só guardaram imagens reduzidas não recuperam pixels originais ausentes; a reconstrução utiliza os dados disponíveis.

## Projetos, histórico e recuperação

O IndexedDB `SplitMergeStudioDB` usa esquema **v2**, com metadados de projeto **v4**. Guarda configurações, miniaturas, imagens, originais e máscaras. Imagens e máscaras imutáveis são referenciadas entre salvamentos; codificações são reutilizadas por revisão. O histórico lista metadados e miniaturas e carrega imagens completas apenas ao abrir o projeto. A migração mantém a leitura dos formatos anteriores, inclusive máscaras PNG legadas.

O autosave agrupa alterações e solicita gravação ao ocultar/sair da página. O fechamento abrupto pode impedir a última gravação. Os pontos de recuperação são criados durante salvamentos com alterações, respeitando um intervalo de 15 segundos, e em operações explícitas. Cada projeto mantém até **seis pontos**, com limite de **64 MiB de ativos históricos adicionais**; os mais antigos são descartados. Sob pressão de quota, versões recuperáveis podem ser removidas para tentar salvar o projeto atual.

Use **Histórico → Recuperar versão** para selecionar um ponto anterior. A restauração preserva o estado substituído quando ele ainda pode ser lido. Isso é diferente dos snapshots **A/B/C**, que guardam apenas parâmetros de acabamento, e do desfazer de máscaras da sessão.

**Projeto → Salvar projeto completo** cria um arquivo `.smproj` com imagens, originais disponíveis, máscaras e ajustes do projeto salvo. O arquivo contém manifesto e dados binários com verificação de integridade. **Importar projeto** valida o conteúdo e cria um novo ID, sem substituir um projeto de mesmo ID. O arquivo é uma cópia portátil do projeto atual; não leva todo o banco, as configurações globais ou a sequência completa de pontos de recuperação.

O histórico pertence à **origem e ao perfil do navegador**. Mudar de porta, hostname, navegador ou perfil pode mostrar outro histórico. Excluir dados do navegador pode removê-lo; quota e armazenamento persistente dependem do navegador. A pasta **`data/` contém exportações de imagem, não o banco IndexedDB**. Use `.smproj` para transportar ou manter uma cópia independente do projeto.

## IA local e modo offline

MediaPipe Tasks Vision **0.10.18**, os arquivos WASM e os modelos de segmentação e landmarks **v1** estão em `assets/vendor/`, com manifesto SHA-256 e licença. A inferência não busca CDN nem versões `latest` e não envia as imagens a um serviço externo. Os modelos são carregados sob demanda; um Worker executa a análise quando suportado, com alternativa local. Resultados repetidos são reutilizados e os modelos são liberados ao limpar os recursos.

O alinhamento chamado “3D” usa landmarks e indicadores de pose para calcular posição, rotação e escala **2D**. Não reconstrói nem deforma a face em 3D. A segmentação tem resolução reduzida e pode exigir correção manual.

Em Configurações, **Preparar uso offline** guarda e verifica todos os ativos do manifesto; **Verificar** confere os arquivos armazenados sem depender da rede. A interface mostra progresso, bytes e falhas, e permite cancelar. O estado pronto só é mostrado quando a verificação termina.

O service worker requer HTTPS, localhost ou `127.0.0.1`. Acesso pelo IP da rede em HTTP não permite instalar esse cache offline; os modelos continuam disponíveis pelo servidor enquanto ele estiver acessível. Remoção de dados ou decisões de armazenamento do navegador podem eliminar o cache. Para atualizar o manifesto após editar os fontes web sem gerar o executável:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\prepare_assets.ps1
```

## Interação, desfazer e acessibilidade

- Roda: zoom no cursor. Espaço + arraste, botão central ou direito: mover a vista. Alt + roda no alinhamento: escala da camada.
- Dois dedos: zoom e movimento. O modo de precisão permite pausar o traço, reposicionar e continuar. O painel mobile possui posições recolhida, intermediária e expandida.
- `F` pressionado: comparação momentânea. `[` e `]`: rotação na etapa 2. `Ctrl+V`: importar para o destino da etapa atual.
- **Desfazer/Refazer**, `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z` ou `Ctrl/Cmd+Y`: seleções e pincéis de máscara, incluindo restauração. O histórico registra blocos alterados de **64×64 px**, limitado a **24 MiB e 60 operações**. Não inclui todos os controles de parâmetros e não é persistido como histórico de edição no projeto.
- Modais controlam o foco, fecham com Escape e o devolvem ao controle de origem. Abas aceitam setas, Home e End. Há nomes acessíveis, foco visível e respeito à preferência por movimento reduzido.

Sete temas, cinco presets e os snapshots A/B/C ajudam a comparar acabamentos. Heatmap, zebra e diagnóstico ΔE são ferramentas de inspeção; não medem a qualidade global da composição.

## Processamento e desempenho

As etapas derivadas são invalidadas por revisão e recalculadas sob demanda. Os Workers das etapas 5/5.5/6 mantêm entradas identificadas por objeto e revisão, evitando copiar novamente imagens e máscaras em ajustes sucessivos. Também reutilizam EDT, geometria da região de fusão, pirâmide de pesos, métricas de detalhe e análise de pele quando suas entradas permitem. Os cálculos de costura ficam restritos à região com margem necessária.

O cache retido tem descarte por uso e limite configurável de **64, 128, 192 ou 256 MiB** na interface, com padrão de 192 MiB. Esse limite não é o consumo total: buffers temporários, originais decodificados, resultados e texturas GPU usam memória adicional. A redefinição do projeto e a liberação de recursos limpam caches. A prévia de detalhes usa WebGL2 quando disponível, com grão e filtros alinhados ao caminho CPU; o navegador oferece alternativas CPU quando necessário.

A interface mostra fases de processamento e permite cancelar. Cálculos síncronos ativos no Worker são interrompidos encerrando o Worker; resultados obsoletos são descartados. Preparações no thread principal e codificação de imagem só podem observar o cancelamento entre suas operações. O progresso é por fase, não uma estimativa exata do tempo restante.

**Configurações → Diagnóstico de desempenho** exibe e exporta JSON com tempos, tarefas longas, contadores de transferência, cache e gravações. As medições pertencem à sessão e não contêm os pixels do projeto.

### Medições comparáveis

Chrome 158 no Windows, mesma máquina e imagens sintéticas texturizadas, máscara elíptica e cache de 128 MiB. Cada etapa teve uma execução inicial e duas repetições; a tabela mostra a média das duas repetições. Os tempos incluem preparação, Worker e construção do resultado.

| Imagem | Fusão antes → agora | Detalhes antes → agora | Pele antes → agora |
| --- | ---: | ---: | ---: |
| 640×800 | 171,1 → 105,3 ms | 61,0 → 25,1 ms | 244,9 → 66,1 ms |
| 1280×1600 | 492,1 → 344,9 ms | 149,4 → 65,0 ms | 795,3 → 215,9 ms |
| 1920×2400 | 1069,3 → 789,5 ms | 351,6 → 139,1 ms | 1621,8 → 372,7 ms |

As repetições passaram a transferir **zero bytes de entrada**; os pixels de saída ainda retornam a cada execução. Os hashes de saída coincidiram com o baseline e o processamento CPU em todos os casos medidos. Os testes de detalhes GPU encontraram diferença máxima de um nível de cor em 255 nas imagens testadas.

A primeira execução com cache vazio pode ser mais lenta: a fusão de 640×800 passou de 199,9 para 333 ms. A amostra é pequena, sintética e não representa fotografias variadas ou desempenho em celular real. Não há garantia de taxa de quadros ou tempo fixo. Reprodução e resultados completos: [tests/COMPUTE.md](tests/COMPUTE.md), [baseline](tests/reports/compute-baseline.json) e [atual](tests/reports/compute-current.json).

## Estrutura

| Arquivo | Responsabilidade |
| --- | --- |
| `index.html`, `css/styles.css` | Estrutura, temas, painéis e responsividade. |
| `js/app.js` | Coordenação das etapas, interface, importação e salvamento. |
| `js/projectState.js` | Estado inicial, revisões e invalidação das etapas. |
| `js/editHistory.js` | Transações de máscara e desfazer/refazer limitado por memória. |
| `js/exportPipeline.js` | Reconstrução na resolução de exportação com originais preservados. |
| `js/studioTools.js` | Controles de projeto, recuperação, progresso, offline e diagnóstico. |
| `js/storage.js`, `js/projectArchive.js` | IndexedDB, ativos compartilhados, recuperação e arquivos `.smproj`. |
| `js/geometry.js`, `js/imageOps.js` | Geometria, máscaras, EDT, entrada, transformação e composição. |
| `js/seamMerge.js`, `js/detailPolish.js`, `js/skinMatch.js` | Fusão, textura/luz/restauração e harmonização de pele. |
| `js/engineBridge.js`, `js/computeWorker.js` | Fila, cache, cancelamento, telemetria e prévia WebGL2. |
| `js/faceSegmenter.js`, `js/faceWorker.js` | Modelos locais, inferência, seleção e landmarks. |
| `js/offline.js`, `sw.js`, `manifest.webmanifest` | Verificação e cache offline, PWA e cliente de pareamento. |
| `js/diagnostics.js` | Tempos por operação, tarefas longas e relatório da sessão. |
| `js/viewport.js`, `js/accessibility.js`, `js/studioPro.js` | Canvas, gestos, acessibilidade, presets e inspeção visual. |
| `js/prompts.js`, `js/types.js` | Prompts embutidos e contratos JSDoc. |
| `server.ps1`, `launcher/Program.cs`, `js/desktopBridge.js` | Servidor LAN, servidor do aplicativo e ciclo de vida desktop. |
| `prepare_assets.ps1`, `build_exe.ps1`, `assets/vendor/` | Integridade, empacotamento e dependências locais fixadas. |

## Verificação de desenvolvimento

Os testes não usam seus projetos: os testes de navegador criam perfis temporários e os de servidor usam diretórios temporários. Node.js executa os testes de lógica; os testes de navegador precisam de Python, `websocket-client` e Chrome ou Edge instalado.

```powershell
node --test .\tests\*.test.js
python -X utf8 .\tests\browser_regression.py
python -X utf8 .\tests\skin_transition_browser.py
python -X utf8 .\tests\skin_transition_browser.py --mobile
python -X utf8 .\tests\editor_regression.py
python -X utf8 .\tests\export_regression.py
python -X utf8 .\tests\compute_regression.py
python -X utf8 .\tests\storage_history.py
python -X utf8 .\tests\test_offline_models.py
python -X utf8 .\tests\test_local_servers.py
python -X utf8 .\tests\test_pairing.py
python -X utf8 .\tests\compute_benchmark.py --output .\tests\reports\compute-current.json
```

O teste de compute cobre equivalência com CPU entre modos de fusão e pele, cache, descarte por memória, restauração e detalhes GPU. O de armazenamento verifica IndexedDB real, versões recuperáveis, arquivos portáteis e falhas. O de offline usa os modelos reais, bloqueia acessos HTTPS externos e verifica o aplicativo armazenado. Os testes de servidor cobrem caminhos, APIs, ativos e pareamento; os de interface incluem teclado, acessibilidade e layout mobile emulado.

Para o executável atualizado, depois do build:

```powershell
python -X utf8 .\tests\test_local_servers.py --exe .\SplitAndMergeStudio.exe
python -X utf8 .\tests\test_offline_models.py --exe .\SplitAndMergeStudio.exe
python -X utf8 .\tests\skin_transition_browser.py --exe .\SplitAndMergeStudio.exe
python -X utf8 .\tests\desktop_regression.py
```

`browser_regression.py --base-url http://127.0.0.1:8765/` permite testar um servidor já aberto. `CHROME_PATH` define um caminho alternativo para o navegador. Confira também a sintaxe JavaScript/PowerShell e o manifesto após mudanças. Layout emulado e testes automatizados desktop não substituem uma validação visual em Android/iOS reais.
