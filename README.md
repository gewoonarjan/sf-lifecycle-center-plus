# Salesforce Lifecycle Center Plus

Laat in Salesforce DevOps Center / Lifecycle Center zien WELKE work items er nu gedeployed worden,
plus de live voortgang van de deployment in de doel-org.

## Installeren in Edge
1. Pak de zip uit in een vaste map (niet verwijderen na installatie).
2. Open `edge://extensions` en zet linksonder **Ontwikkelaarsmodus** aan.
3. Klik **Uitgepakte extensie laden** en kies de map `salesforce-lifecycle-center-plus`.
4. Herlaad het DevOps Center-tabblad.

## Wat je ziet
- In de pipeline zelf, in de kolom van de doel-stage direct onder de spinner: een blok "Deploying now"
  met de work items (nummer + titel, klikbaar), wie de promotie startte en hoe lang hij loopt.
  De bijbehorende kaartjes in die kolom krijgen een blauwe rand. Op de pagina van een pipeline zie je alleen de
  promoties van die pipeline, niet die van andere pipelines in dezelfde org.
- Per deployment de voortgang: components x/y, Apex-tests x/y, fouten en de huidige stap.
  Hiervoor moet je in dezelfde browser ook ingelogd zijn in de doel-org (bv. Production);
  anders toont het paneel een link om in te loggen.
- Het paneel rechtsonder verschijnt alleen nog bij een fout of als de plek in de pipeline niet
  gevonden wordt. Op andere DevOps Center-pagina's toont het de lopende promoties van de hele org.
  Invoegen uitzetten kan met `INLINE = false` bovenin `content.js`.
- In **Activity History** en **Change List**: bij commits die buiten de UI om zijn gedaan (rechtstreeks in Git)
  een badge `External commit: <auteur>` in plaats van de naam die Salesforce toont. Dat is namelijk de gebruiker
  wiens sessie de commit synchroniseerde. Hoort het Git-adres bij een Salesforce-gebruiker, dan staat diens naam
  er; anders de Git-naam. Hover voor de ruwe Git-auteur en de commit-SHA.
- Een badge `Stalled · 30h` bij work items die te lang in dezelfde status staan: in de pipeline, in lijsten en op
  het work item. Oranje vanaf de grens, rood vanaf twee keer de grens. Een deployment die te lang loopt krijgt ook
  `Stalled`.
- In de laatste stage van de pipeline: alle doorgezette work items per datum, in plaats van alleen de laatste drie.
  **Copy list** kopieert de nummers en titels van die dag.
- Onder **Approved Work Items** in de pipeline: een blok **In Review Work Items** met de items die nog in review staan. Met
  **Ready to Promote** zet je een item direct op die status. De pagina ververst daarna vanzelf, zodat het item bij Approved Work Items staat.
- In de stage vóór de laatste (bv. UAT): per work item een knop **Prepare**, zonder eerst het menu en het venster
  *Select Work Items to Promote* te openen. Tijdens de voorbereiding staat er een spinner met **Preparing…**, daarna **Ready**
  of **Failed** met de foutmelding en **Retry**.
- Bij elk work item in de pipeline (behalve in de laatste stage) een GitHub-icoon, en op de pagina van het work item naast Branch een
  kolom **Pull Request**. Beide linken naar de gewijzigde bestanden van
  de Pull Request in GitHub. Salesforce wist het nummer na een promotie; de extensie onthoudt het laatste nummer in je browser. Heeft
  hij het nummer nooit gezien, dan opent de link de merge-commit, met dezelfde gewijzigde bestanden. Alleen voor github.com.
- In de pipeline: een potloodje naast het work item-nummer om de titel aan te passen. Enter slaat op, Escape annuleert.
  Heeft iemand anders de titel intussen gewijzigd, dan wordt er niets opgeslagen.
- In lijsten met work items: gesloten items ouder dan twee dagen zijn verborgen. Boven de lijst
  staat hoeveel, met een knop om ze te tonen.

## Instellingen
Klik op het icoon van de extensie in de werkbalk. Wijzigingen worden direct opgeslagen en toegepast.
- **Promotions to show**: de laatste twee dagen per datum (met "Show older"), of de standaardlijst van Salesforce.

**Display**
- **Show In Review items**: het blok In Review Work Items wel of niet tonen (standaard aan).
- **Show links to pull requests**: het GitHub-icoon en de kolom Pull Request tonen (standaard aan).
- **Edit titles in the pipeline**: het potloodje tonen (standaard aan). Uit = de extensie kan geen titels wijzigen.
- **Show Copy list for promotions**: de knop **Copy list** tonen (standaard aan).
- **Hide items closed over 2 days ago**: gesloten items van meer dan twee dagen geleden verbergen in lijsten.
- **Hide Agentforce**: verbergt **Agentforce Vibes Org** in de kop en de knop **Resolve Using Agentforce** bij een fout (standaard uit).

**Deployment**
- **Show Ready to Promote button**: de knop bij items in review tonen (standaard aan). Uit = de extensie kan die status niet zetten.
- **Show Prepare button**: de Prepare-knoppen tonen (standaard aan). Uit = de extensie kan niets voorbereiden.
- **Production tests** en **Other stage tests**: welke testoptie alvast gekozen is als **Promotion Options** opent, voor de laatste
  stage en voor de andere. Je kunt daar nog iets anders kiezen. **No tests (default)** laat de keuze van Salesforce staan. Bij
  **Relevant tests (Beta)** eist Salesforce 75% dekking per gewijzigde Apex-class en -trigger.

**Stalled**
- **Show stalled notices**: de `Stalled`-badges tonen (standaard aan). Uit = ook de grenzen hieronder zijn verborgen; ze blijven wel bewaard.
- **Stalled after**: de grens per status en voor een lopende deployment (leeg = uit), en of weekenden meetellen.

## Hoe het werkt
Via de REST API van je eigen orgs, met de sessies waarmee je al bent ingelogd. Er gaat niets naar externe servers.
De extensie leest alleen, met drie uitzonderingen. Een klik op **Ready to Promote** zet de status
(`PATCH /connect/devops/projects/{id}/workitem/{id}`, zoals de Salesforce CLI, alleen vanuit In Review). Bij het aanpassen van een titel slaat hij `WorkItem.Subject` op.
Na een klik op **Prepare** of **Retry** vraagt hij Salesforce om het work item voor te bereiden
(`POST /connect/devops/pipelines/{id}/promote/oneoff/prepare`, dezelfde actie als in het Custom Promotion-venster).
Salesforce maakt dan met jouw rechten een branch en een pull request aan. De extensie start zelf nooit een deployment.
- Next-generation DevOps Center: `DevopsPipelnStgProm` (status NEW / IN_PROGRESS / FINALIZING),
  `DevopsPipelnStgPromWkItem` (de work items) en `DevopsEnvDeployment` (deployment-id + doel-org).
  Op de pagina van een pipeline (`/lightning/r/DevopsPipeline/<id>/view`) gefilterd op `PipelineStage.DevopsPipelineId`.
- Voortgang: Tooling API `DeployRequest` in de doel-org.
- Oude managed package (`sf_devops__`): automatische fallback, zonder voortgangsbalk en altijd voor de hele org.
- Git-auteur: `WorkItemComponent.ChangedBy` bij commits met `DevopsRequestInfo.OperationType = INSPECT`,
  gekoppeld op record-id (Change List) of op work item + commitdatum (Activity History).
- Tijd in status: de laatste `WORK_ITEM_STATE_TRANSITION` in `DevopsActivityLog`. `LastModifiedDate` verandert ook
  bij elke sync en is daarvoor niet bruikbaar.
- Instellingen staan in `chrome.storage.sync` van je browserprofiel.

Vereist: "API Enabled", leesrechten op de DevOps Center-objecten, en voor de voortgang
"View Setup and Configuration" in de doel-org.
API-verbruik: de pipelinepagina krijgt van Salesforce zelf door dat er een promotie start, verandert of klaar is, ook van
collega's. De extensie kijkt daarnaar en vraagt pas iets op als er iets verandert. Alleen zolang het tabblad zichtbaar is:
- In rust op de pipeline circa 16 calls per uur: elke 5 min één voor voorbereidingen en items in review (en elke 30 min ook de
  statussen, in dezelfde call), en elke 15 min één ter controle of er een deployment loopt.
- Het overzicht per datum: alleen bij het openen, na een promotie naar de laatste stage en bij een nieuwe dag.
- Tijdens een deployment 1 call per 10 s, plus 1 in de doel-org voor de voortgang. Tijdens een voorbereiding 1 per 3 s, na 30 s 1 per 10 s.
- Andere DevOps Center-pagina's tonen geen deployments: daar 1 call per 2 min.
- Het filter per pipeline kost geen extra calls. Alleen als je rechtstreeks van de ene pipeline naar de andere gaat,
  volgt er direct één controle voor de nieuwe pipeline.
- Lijsten met work items: 1 call per 30 min, en direct als de status in de lijst verandert.
- Git-auteurs: 1-3 calls per nieuw getoonde lijst, daarna uit het geheugen van het tabblad.
Queries die op hetzelfde moment nodig zijn, gaan in één Composite-aanvraag (maximaal 5); die telt als één call.
Lukt een aanvraag niet (sessie verlopen, geen rechten, storing), dan probeert de plugin het met oplopende tussenpozen opnieuw, tot hooguit eens per 15 minuten.
