# Guide d'utilisation de KorePilot

KorePilot est une console web pour les machines virtuelles qui tournent sur Kubernetes avec KubeVirt. Ce guide
explique comment utiliser chaque page. Il est aussi intégré à l'application : ouvrez **Aide** en bas de la barre
latérale, ou le **?** à côté du titre d'une page.

<a id="start"></a>
## Premiers pas

### Connexion

Quand KorePilot tourne dans le cluster, il demande d'abord de vous connecter :

- avec votre **email et votre mot de passe**, si la page les demande (votre administrateur fixe le mot de passe) ;
- ou avec un **jeton Kubernetes** : collez le jeton fourni par votre administrateur (la page de connexion
  affiche la commande qui en crée un). Sur la page email, *Se connecter plutôt avec un jeton* y passe.

- Vous voyez et faites exactement ce que ce jeton autorise : KorePilot n'a aucun droit propre. Si un bouton
  échoue avec `403 Forbidden`, votre jeton n'autorise pas cette action.
- Le navigateur garde la session jusqu'à l'expiration du jeton ou jusqu'à **Se déconnecter**, en bas de la
  barre latérale. Après cinq mots de passe erronés, votre compte est bloqué 15 minutes.
- Si votre compte appartient à un locataire (tenant), vous ne voyez que votre namespace : pas de page *Nœuds*, et le
  côté Kubernetes montre ce namespace. Les boutons que votre compte ne peut pas utiliser (*Journaux*, *Redémarrer*,
  *Mettre à l’échelle*) y sont grisés.

Quand KorePilot tourne sur votre propre ordinateur, il n'y a pas de connexion : il utilise votre kubeconfig.
Choisissez le cluster dans la liste en haut de la barre latérale.

### Se repérer

- Les administrateurs choisissent le namespace des pages VM dans **Namespace des VM**, en haut de la barre
  latérale ; le navigateur s'en souvient.
- Le sélecteur en haut de la barre latérale passe de **Virtualisation** (les VM) à **[Kubernetes](#kubernetes)**
  (Deployments, Pods…).
- Côté virtualisation, la **barre latérale** liste les pages : *Machines virtuelles*, *Snapshots* et *Sauvegardes* (charges de travail), puis
  *Nœuds*, *Réseau*, *Stockage*, *Images* et *Tailles et profils* (infrastructure).
- En bas : le cluster courant, **Aide**, **À propos** (versions de KorePilot et du cluster), le thème clair /
  sombre et le choix de langue **EN / FR**.
- Toutes les listes **se mettent à jour en direct** : il n'y a pas de bouton d'actualisation. Une VM qui
  démarre, un disque qui finit son import, un nouvel événement : ils apparaissent d'eux-mêmes.
- La plupart des listes ont un champ de **filtre** en haut à droite.
- Toutes les VM sont dans un même namespace, fixé par votre administrateur.

<a id="vms"></a>
## Machines virtuelles

La liste des VM affiche pour chacune son nom, son état, ses vCPU, sa mémoire, le nœud où elle tourne, son
adresse IP et sa stratégie d'exécution. Une étiquette à côté du nom signale les GPU ou autres périphériques de
l'hôte (par ex. `GPU L40S`). Cliquez sur un nom pour ouvrir la [page de la VM](#vm).

Les **tags** (par ex. `web`, `env=prod`), donnés à la [création de la VM](#new-vm) ou sur la [page de la VM](#vm), s'affichent à côté de son nom.
Choisissez-en un dans la liste des tags en haut à droite, ou cliquez sur un tag, pour ne voir que les VM qui le
portent ; cliquez-le à nouveau, ou choisissez *Tous les tags*, pour les revoir toutes.

Les boutons en fin de ligne agissent sur la VM : **Démarrer** (ou **Reprendre**), **Console** et **VNC** quand
elle tourne, et **⋯** pour le reste. Les mêmes actions sont sur la page de la VM.

| Action | Effet |
|---|---|
| **Démarrer** | Démarre la VM. |
| **Arrêter** | Demande au système invité de s'éteindre proprement (comme un appui sur le bouton d'alimentation), attend son délai de grâce, puis coupe. La VM reste éteinte jusqu'à ce que vous la démarriez. |
| **Arrêt forcé** | Coupe immédiatement, comme débrancher la prise. Les données non enregistrées dans l'invité sont perdues. |
| **Redémarrer** | Arrêt propre puis nouveau démarrage. La VM peut revenir sur un autre nœud. |
| **Redémarrage forcé** | Tue la VM immédiatement et la redémarre. |
| **Redémarrer l'invité** | Demande au système d'exploitation de redémarrer. Même nœud ; la VM ne s'arrête pas. |
| **Suspendre / Reprendre** | Suspend les vCPU. La VM garde sa mémoire mais ne tourne plus et ne répond plus sur le réseau jusqu'à la reprise. |
| **Geler / Dégeler les systèmes de fichiers** | L'invité vide ses caches et gèle ses disques, pour une sauvegarde cohérente. Les écritures dans l'invité attendent le dégel (automatique après 5 minutes). Nécessite l'agent invité. |
| **Migrer** | Déplace la VM en marche vers un autre nœud sans l'arrêter : voir [Migration à chaud](#migrate). Possible seulement si la page de la VM indique *Migration à chaud : Possible*. |
| **Prendre un snapshot** | Voir [Snapshots](#snapshots). |
| **Voir le YAML** | Affiche la définition Kubernetes de la VM, à copier ou à [modifier](#yaml). |
| **Supprimer la VM** | Supprime la VM et les disques qu'elle a créés. Les disques attachés avec *L'utiliser directement* sont conservés. Irréversible. |

Les actions qui arrêtent ou suppriment demandent une confirmation. Une action grisée indique pourquoi au survol.

### Stratégie d'exécution

La stratégie d'exécution dit ce que fait Kubernetes quand la VM s'arrête :

- **Always** : toujours en marche ; relancée si elle s'arrête ou plante.
- **RerunOnFailure** : relancée seulement en cas d'échec ; un arrêt propre depuis l'invité la laisse arrêtée.
- **Once** : tourne une fois, jamais relancée.
- **Manual** : démarrée et arrêtée seulement à la main.
- **Halted** : maintenue arrêtée. *Arrêter* met cette valeur.

<a id="vm"></a>
## La page d'une VM

Ouvrez une VM depuis la liste pour tout voir d'elle, en cartes :

- **Vue d'ensemble** : état, nœud, durée de fonctionnement, stratégie d'exécution, possibilité de **migration à
  chaud** (et pourquoi si non), labels, et ses **tags** : **Modifier** les change (même format que dans
  l'assistant ; **Échap** annule). Le lien n'apparaît que si votre compte peut modifier la VM.
- **Calcul** : les vCPU et leur répartition, le modèle de CPU, la mémoire, les GPU et périphériques de l'hôte, la
  taille (instancetype) et le profil d'OS (preference). **Modifier…** change la taille : voir ci-dessous.
  **Ajouter un GPU…** transmet un GPU à la VM, et le × d'un GPU le retire (voir [GPU](#add-gpu)).
- **OS invité** : OS, noyau, nom d'hôte, fuseau horaire, utilisateurs connectés et systèmes de fichiers avec
  leur occupation. Nécessite l'**agent invité QEMU** dans la VM ; sans lui, la carte le signale.
- **Disques** et **Réseau** : chaque disque avec sa source et sa taille ; chaque interface réseau avec son
  adresse MAC et ses adresses IP. **Ajouter un disque…** ajoute un disque (voir
  [Ajouter un disque](#add-disk)) ; sur un disque, le bouton d'agrandissement l'agrandit (voir
  [Agrandir un disque](#grow-disk)) et la corbeille le retire de la VM (voir [Retirer un disque](#remove-disk)).
  **Ajouter une carte réseau…** ajoute une interface réseau, et la corbeille d'une interface la retire (voir
  [Interfaces réseau](#add-nic)).
- Les **Snapshots** de cette VM.
- **Métriques** : graphiques CPU, mémoire, réseau et disque. Choisissez la période dans la carte. Si aucun
  Prometheus n'est trouvé, indiquez-le avec **modifier** (`namespace/service:port`).
- **Événements** (environ la dernière heure, tels que conservés par le cluster) et **Conditions** : le premier
  endroit où regarder quand une VM ne démarre pas.

### Changer la taille

Sur la carte Calcul, **Modifier…** règle la **taille** de la VM : un autre type d'instance, ou pour une VM
dimensionnée à la main (sans type d'instance), son nombre de **vCPU** et sa **mémoire**. KubeVirt applique le
changement au prochain démarrage : cochez **Redémarrer <nom> maintenant** pour éteindre proprement l'invité et le
relancer tout de suite. Le profil d'OS ne se change pas ici : il fixe le bus disque et le modèle de carte réseau,
et un invité sans les pilotes correspondants ne démarrerait plus (pour Windows, voir [VM Windows](#windows)).

Tant que la VM n'a pas redémarré, sa page affiche **En attente d'un redémarrage** avec ce qui a changé (par exemple
*vCPU 8 → 12 · Mémoire 16 GiB → 32 GiB · Disque disk1 ajouté*) et un bouton **Redémarrer**, et la liste des VM la marque **Redémarrage
requis**. Il en va de même des changements faits dans le YAML ou avec `kubectl`. Si le nœud n'a pas la place pour
la nouvelle taille, la VM reste en attente après le redémarrage : réduisez la taille pour la démarrer.

<a id="yaml"></a>
### Modifier le YAML

Pour les réglages que les pages ne proposent pas : ouvrez le **YAML** et cliquez sur **Modifier**. Le statut et les
champs remplis par le cluster sont omis. La ligne du bas liste vos modifications ; **Appliquer** les enregistre. Un
champ mal orthographié est refusé et nommé, et votre texte reste. Le nom, le namespace et le kind ne peuvent pas
changer.

- Une VM en marche prend la plupart des changements à son prochain redémarrage : sa page affiche alors **En attente
  d'un redémarrage**.
- Modifier le modèle de pod d'un Deployment, StatefulSet ou DaemonSet remplace en général ses pods.
- Si quelqu'un a modifié l'objet pendant votre édition, rien n'est enregistré : l'éditeur réunit ses modifications et
  les vôtres, et liste les valeurs que vous avez tous deux changées (les vôtres sont gardées). Vérifiez, puis
  **Appliquer** de nouveau, ou **Abandonner mes modifications, garder les leurs**.

**Modifier** est grisé quand votre compte n'a pas le droit de modifier l'objet.

<a id="consoles"></a>
## Consoles

Quand une VM tourne, deux consoles sont disponibles, depuis la liste ou la page de la VM :

- **Console** : la console **série**, un terminal texte. Rapide, et facile à copier ; les images cloud Linux
  l'utilisent. Windows n'y affiche rien tant qu'EMS n'est pas activé dans l'invité (voir
  [VM Windows](#windows)). Une ligne série ne transmet pas la taille de la fenêtre à l'invité : son shell suppose
  80 colonnes et les longues lignes se replient sur elles-mêmes. Avec **Ajustement auto** (actif par défaut), la
  console tape elle-même ` stty rows … cols …` dès qu'une invite de shell s'affiche, et de nouveau après un
  redimensionnement de la fenêtre ; l'espace initial le garde hors de l'historique de bash. **Ajuster à la
  fenêtre** le fait à la main, pour une invite que la console ne reconnaît pas (qui ne finit pas par `$` ou `#`).
- **VNC** : l'écran **graphique**, avec clavier et souris. Fonctionne avec tous les OS, y compris pendant le
  démarrage et l'installation.

VNC a un bouton **Ctrl+Alt+Del**, car cette combinaison de touches irait à votre propre ordinateur. Si la console
série se déconnecte, choisissez **Reconnecter**.

Fermez la fenêtre de console avec **×** ; la VM continue de tourner.

<a id="new-vm"></a>
## Créer une VM

**Nouvelle VM** dans la liste des VM ouvre un assistant en six étapes. **Suivant** reste désactivé tant que
l'étape n'est pas valide ; un texte rouge sous un champ dit ce qui ne va pas. Vous pouvez revenir à toute étape
terminée.

1. **Général**
   - **Partir de** : *Copie de …* reprend les tailles, l'image, le réseau et l'utilisateur d'une VM existante.
     Le nom, la MAC et l'IP sont choisis à neuf.
   - **Profil d'OS** : le système invité. Il fixe le bus disque, le modèle de carte réseau, le micrologiciel et
     d'autres réglages. *Aucun* signifie une VM Linux configurée par l'assistant (disques et carte réseau virtio,
     cloud-init).
   - **Nom** : lettres minuscules, chiffres et tirets. Les disques prennent ce nom (VM `web1` : disques `web1-root`, `web1-data`).
   - **Tags** : facultatifs, séparés par des virgules : un mot (`web`) ou `clé=valeur` (`env=prod`). Lettres,
     chiffres, `-`, `_` et `.`. La liste des VM se filtre par eux. *Copie de …* les reprend aussi. Ce sont des
     labels Kubernetes `tags.korepilot.io/…` : `kubectl get vm -l tags.korepilot.io/env=prod` les trouve aussi.
   - **Stratégie d'exécution**, **Stratégie d'éviction** (ce qui se passe quand son nœud est vidé), **Délai
     d'arrêt** (secondes pour un arrêt propre avant que la VM soit tuée).
2. **Calcul**
   - **Taille** : une taille prédéfinie (instancetype), ou *Personnalisée* pour choisir vous-même les **cœurs
     vCPU** et la **Mémoire**. Les indications donnent le plus gros nœud, pour ne pas demander plus qu'un nœud
     n'a.
   - **Modèle de CPU** : *host-passthrough* est le plus rapide, mais la VM ne peut alors migrer que vers des
     nœuds identiques.
   - **Micrologiciel**, **TPM virtuel**, **Nombre de GPU** et **Optimisation des performances** (threads et files d'E/S
     dédiés).
3. **Stockage**
   - **Source du disque racine**, d'où vient le disque système :
     - **URL HTTP(S) (images KorePilot)** : une image envoyée sur la page [Images](#images), ou toute URL que le
       cluster peut joindre.
     - **Objet S3 (image cloud)** : une image dans un bucket S3, avec un secret contenant les clés.
     - **DataVolume existant** : un disque déjà présent sur la page [Stockage](#storage). **Le cloner
       (recommandé)** donne à la VM sa propre copie et laisse l'original réutilisable. **L'utiliser directement**
       donne à la VM ce disque lui-même : il n'est pas copié, et il est conservé quand la VM est supprimée.
   - **Taille du disque racine** : au moins la taille de l'image. Linux agrandit son système de fichiers à cette
     taille au premier démarrage ; sous Windows, étendez `C:` vous-même ensuite.
   - **Classe de stockage** (vide : celle par défaut du cluster) et un **Disque de données** optionnel, un
     second disque vide.
4. **Réseau**
   - **Réseau de pods (masquerade)** : la VM est derrière l'IP de son pod ; joignable depuis le cluster via des
     services.
   - **Pont** sur un réseau des nœuds : la VM a sa propre **MAC** et sa propre **IP** sur ce réseau, comme une
     machine physique. Choisissez **Statique** pour fixer l'adresse IP, la passerelle et les serveurs DNS
     (appliqués par cloud-init), ou **DHCP / défaut de l’invité**. L'assistant propose la prochaine IP libre et prévient
     si une autre VM l'utilise déjà.
   - L'**adresse MAC** est fixe sur les deux types de réseau (la prochaine libre est proposée). Sans elle, la VM en
     change à chaque démarrage, et beaucoup d'images Linux perdent alors leur réseau.
5. **Accès** (Linux)
   - **Utilisateur** : créé au premier démarrage, avec `sudo` sans mot de passe.
   - **Mot de passe** : un **hash** (recommandé ; à générer avec `mkpasswd -m sha-512`), un mot de passe
     **en clair** (enregistré dans la définition de la VM, visible par quiconque peut la lire), ou **aucun**
     (clé SSH seulement).
   - **Clés SSH autorisées**, une par ligne, et si SSH accepte les mots de passe.
   - **Installer l'agent invité QEMU** (coché par défaut) : installé et démarré au premier démarrage, la VM doit
     donc accéder à Internet (ou à un miroir de paquets). Il remplit la carte *OS invité* et donne des
     snapshots cohérents.
   - Windows n'a pas de cloud-init : définissez le mot de passe Administrateur et l'IP dans la console VNC au
     premier démarrage.
6. **Vérification** : les objets Kubernetes qui vont être créés, en YAML. Vous pouvez les modifier ; toucher de
   nouveau au formulaire annule vos modifications. **Créer la VM** les crée.

Raccourcis : sur la page [Stockage](#storage), le **+** d'un DataVolume ouvre l'assistant avec ce disque comme
disque racine ; sur la page [Images](#images), une image peut d'abord devenir un DataVolume.

<a id="snapshots"></a>
## Snapshots

Un snapshot enregistre les disques et les réglages d'une VM à un instant donné. Prenez-en un depuis le menu
**⋯** d'une VM, depuis sa page, ou avec **Prendre un snapshot** sur la page Snapshots. La fenêtre indique sa
cohérence :

- **Hors ligne (VM arrêtée)** : la VM est arrêtée ; entièrement cohérent.
- **En ligne · systèmes de fichiers gelés** : en marche avec l'agent invité ; les disques de l'invité sont gelés
  un instant, le snapshot est donc cohérent.
- **En ligne · cohérent après crash** : en marche sans l'agent invité ; comme une coupure de courant.
  Généralement suffisant, mais installez l'agent invité pour mieux faire.

Les disques qui ne peuvent pas être inclus sont listés comme ignorés.

Depuis la page Snapshots, **Restaurer** un snapshot :

- **sur place** : les disques et réglages de la VM reviennent à l'état du snapshot. Tout ce qui a été écrit
  depuis est perdu. Une VM en marche est d'abord arrêtée et reste arrêtée.
- **dans une nouvelle VM** : une copie avec ses propres disques et une nouvelle MAC et IP ; la VM d'origine
  n'est pas touchée. Choisissez si elle démarre une fois restaurée.

La liste **Restaurations** garde l'historique des restaurations ; y supprimer un enregistrement n'annule pas la
restauration.

<a id="backups"></a>
## Sauvegardes

Un snapshot reste sur le stockage de la VM et disparaît avec lui. Une **sauvegarde** est une copie chiffrée dans un
bucket S3, avec la définition de la VM, à partir de laquelle on peut recréer la VM. La page est réservée aux
administrateurs.

**Cible.** À définir une fois par namespace : l'adresse S3, un bucket, le Secret contenant les clés S3 et un mot de
passe de chiffrement. Gardez aussi ce mot de passe hors du cluster : sans lui, personne ne peut lire les sauvegardes.
Utilisez un stockage sur un autre serveur ; un bucket dans le même cluster ne convient que pour un test.

- **Sauvegarder maintenant** prend un snapshot de la VM et en copie les disques choisis, tous tels qu'ils étaient à cet
  instant. Une VM en marche continue de tourner. Avec l'agent invité, ses systèmes de fichiers sont figés un instant ;
  sans lui, la copie est comme après une coupure de courant. Dans les deux cas, une base de données redémarre comme
  après un plantage. Arrêtez d'abord la VM, ou exportez ses bases, si cela ne suffit pas. **Cohérence** indique ce que
  chaque sauvegarde a obtenu.
- **Planification** : tous les jours, toutes les semaines ou une expression cron, et le nombre de sauvegardes à garder.
  Une VM a une seule planification. Une planification ne supprime jamais les sauvegardes faites à la main. Après avoir
  remplacé ou retiré un disque, ouvrez la planification et enregistrez-la de nouveau ; la page indique quand il le faut.
- Le disque entier est lu à chaque fois, mais seules les nouvelles données sont stockées : voir **Stocké** à côté de
  **Taille**.
- **Restaurer** crée une nouvelle VM, avec une nouvelle adresse MAC (et IP, si cloud-init la définit). L'original n'est
  pas touché. La VM apparaît une fois ses disques remplis, et reste arrêtée jusqu'à ce que vous la démarriez. Les
  réglages faits dans l'invité suivent : vérifiez-les avant de faire tourner les deux.
- **Télécharger** (la flèche) enregistre les fichiers d'une sauvegarde sur votre ordinateur : chaque disque en image
  compressée (`.img.gz`), et la définition de la VM (`.json`). Gardez KorePilot ouvert jusqu'à ce que le navigateur
  lance le téléchargement. Ces fichiers ne sont **pas chiffrés**.
- **Restaurer depuis des fichiers** recrée la VM à partir de ces fichiers, ici ou dans un autre KorePilot. Aucune cible
  n'est nécessaire : cela marche aussi sur un cluster fraîchement installé. Choisissez ensemble le `.json` et tous les
  `.img.gz` d'une même sauvegarde, et gardez la page ouverte pendant leur téléversement ; les disques sont ensuite
  remplis en arrière-plan. Si le nom et les adresses MAC de la VM sont libres, elle revient telle qu'elle était ; sinon
  elle en reçoit de nouveaux, et cloud-init la configure de nouveau. Elle reste arrêtée jusqu'à ce que vous la
  démarriez. Les copies téléversées sont supprimées de la page [Images](#images) une fois les disques remplis et la
  page Sauvegardes ouverte. Les fichiers téléchargés avec KorePilot 0.2.44 n'indiquent pas la taille des disques :
  vérifiez celles que propose la fenêtre. Ce que la VM utilise en dehors de ses disques (son réseau, ses Secrets) doit
  exister.
- **Activité** montre ce qui tourne et ce qui a échoué, avec les **Journaux**.

Seuls les volumes en mode bloc sont sauvegardés. L'état d'un TPM virtuel et les variables UEFI enregistrées ne le sont
pas.

<a id="storage"></a>
## Stockage

La page Stockage liste les **DataVolumes** : les disques des VM. Pour chacun : sa source, sa taille, son état
(avec la progression de l'import) et la VM qui l'utilise.

- **Nouveau DataVolume** crée un disque depuis une URL HTTP(S) (images KorePilot en premier), un objet S3, ou un
  clone d'un autre DataVolume. **Importer immédiatement** lance le téléchargement maintenant ; sinon, sur certains
  stockages, rien ne se passe tant qu'aucune VM n'utilise le disque. Donnez une taille au moins égale à la taille
  virtuelle de l'image. Le mode de volume **Block** est celui qu'utilisent normalement les VM ; l'accès
  **ReadWriteMany** est nécessaire à la migration à chaud, si le stockage le permet.
- Cliquez sur un DataVolume pour voir ses **événements**, y compris ceux des volumes et des pods d'import créés
  pour lui. Quand un import échoue ou bloque, la raison est là.
- Le **+** d'une ligne crée une **nouvelle VM depuis ce DataVolume** (une fois importé). **Supprimer** efface le disque et ses données ; un
  disque utilisé par une VM ne peut pas être supprimé.

L'onglet **PVCs** est la vue Kubernetes : tous les volumes (PVC) du namespace. Ceux des DataVolumes ont
**DataVolume** comme origine ; les autres sont les disques de données créés par l'assistant (`web1-data`), les
disques de snapshots restaurés, l'état TPM / EFI d'une VM, et les volumes d'autres applications (**Utilisé par**
indique alors le pod). Supprimer une VM laisse son disque de données derrière elle : un PVC sans DataVolume
qu'aucune VM ni aucun pod n'utilise est marqué **inutilisé**, et l'onglet indique combien il y en a. Seuls ceux-là
peuvent être supprimés ici, avec leurs données ; le PVC d'un DataVolume part avec son DataVolume. Le bouton
d'agrandissement d'un PVC l'agrandit, comme ci-dessous.

<a id="grow-disk"></a>
### Agrandir un disque

Le bouton d'agrandissement d'un disque (page de la VM) ou d'un PVC (onglet PVCs) demande une taille plus grande :
saisissez-la, ou choisissez **+10 GiB**, **+50%** ou **×2**. Un disque ne fait que grandir : Kubernetes ne sait pas
réduire un volume. La classe de stockage doit le permettre (la fenêtre le signale sinon), et il faut le droit de
modifier les PVC, qu'ont les opérateurs de VM et les administrateurs.

Une VM **en marche** voit un volume **Block** agrandi en quelques secondes ; une VM arrêtée, à son prochain
démarrage. L'invité doit ensuite étendre sa partition et son système de fichiers, ce que la fenêtre montre pour le
périphérique du disque : sous Linux `growpart` puis `resize2fs` (ext4) ou `xfs_growfs` (xfs), sous Windows
**Gestion des disques → Étendre le volume**. Ubuntu et la plupart des images cloud agrandissent seules leur
partition racine au démarrage.

<a id="add-disk"></a>
### Ajouter un disque

Sur la page de la VM, **Disques → Ajouter un disque…** ajoute un disque à la VM :

- **Nouveau disque vierge** : un nouveau PVC vide, de la taille, la classe de stockage et le mode de volume choisis
  (Block est le plus rapide pour les VM). Il est nommé d'après la VM et le disque (`<vm>-disk1`) et reste quand le
  disque est retiré de la VM.
- **PVC existant** : un PVC qu'aucune VM ni aucun pod n'utilise, par exemple un disque gardé d'une VM supprimée.
  Le PVC d'un DataVolume est attaché via son DataVolume. N'attachez pas une image dont d'autres VM sont clonées :
  l'invité écrit dessus.

Le **bus** est virtio par défaut (le plus rapide ; Linux a les pilotes), ou celui du profil d'OS quand la VM en a
un (profils Windows : sata). Le disque reçoit son nom comme numéro de série : un invité Linux le trouve sous
`/dev/disk/by-id/virtio-<nom>`, quel que soit son ordre.

KubeVirt attache le disque au **prochain démarrage** de la VM : cochez **Redémarrer <nom> maintenant** pour la
redémarrer tout de suite. D'ici là, sa page affiche **En attente d'un redémarrage**. (KorePilot ne branche pas de
disque à chaud dans une VM en marche : il faudrait un bus SCSI, et KubeVirt 1.9 n'y arrive pas du tout dans les
namespaces dont le ServiceAccount par défaut ne monte pas son jeton, comme le règlent les clusters durcis tels que
le profil CIS de RKE2.)

Un nouveau disque est vide : la fenêtre se termine par les commandes pour le formater et le monter dans un invité
Linux. Sous Windows, ouvrez la **Gestion des disques**, initialisez le disque et créez un volume. Ajouter un
disque demande le droit de modifier la VM et de créer des PVC, qu'ont les opérateurs de VM et les administrateurs.

<a id="remove-disk"></a>
### Retirer un disque

La corbeille d'un disque (page de la VM, carte Disques) le retire de la VM. Choisissez le sort de ses données :

- **Garder le disque** (par défaut) : le PVC ou le DataVolume reste, avec ses données. La page Stockage le liste,
  et **Ajouter un disque… → PVC existant** le rattache, à cette VM ou à une autre. Un disque que la VM a créé
  elle-même (en général son disque racine) est détaché de la VM : supprimer la VM plus tard ne le supprime pas.
- **Supprimer le disque et ses données** : le PVC ou le DataVolume est supprimé définitivement. Non proposé quand
  une autre VM ou un pod l'utilise aussi. Tant que la VM tourne avec, Kubernetes attend qu'elle ne l'utilise plus.

Comme pour un ajout, KubeVirt l'applique au **prochain démarrage** de la VM : cochez **Redémarrer <nom>
maintenant** pour redémarrer tout de suite ; d'ici là, la page de la VM affiche **En attente d'un redémarrage**.
La fenêtre prévient quand la VM démarre sur ce disque (elle ne démarrera plus sans lui) et quand c'est le disque
cloud-init. Retirer un disque demande le droit de modifier la VM ; le supprimer, celui de supprimer les PVC ou les
DataVolumes.

<a id="add-gpu"></a>
### GPU

Sur la page de la VM, **Calcul → Ajouter un GPU…** transmet des GPU (ou d'autres périphériques annoncés par les
nœuds, comme `nvidia.com/L40S`) à la VM, entiers : choisissez le périphérique et le nombre. La fenêtre indique
combien sont libres sur un même nœud (une VM a besoin de toutes ses cartes sur le même nœud) ; les cartes d'une VM
en marche comptent comme libres pour elle, puisqu'un redémarrage les lui rend d'abord. S'il y en a trop peu, elle
prévient : la VM resterait en attente après le redémarrage jusqu'à ce qu'assez se libèrent.

KubeVirt ne transmet les périphériques qu'au démarrage de la VM : cochez **Redémarrer <nom> maintenant**, sinon la
carte arrive au prochain redémarrage (la carte Calcul l'indique **en attente** d'ici là). Le × d'un GPU le retire,
là aussi au prochain démarrage ; la carte est alors libre pour d'autres VM. Une VM avec une carte transmise ne peut
pas migrer à chaud. Dans l'invité, installez le pilote du fabricant (sous Ubuntu, `sudo ubuntu-drivers install`,
puis redémarrez). Les deux demandent le droit de modifier la VM.

<a id="add-nic"></a>
### Interfaces réseau

Sur la page de la VM, **Réseau → Ajouter une carte réseau…** ajoute une interface : pontée sur une des
NetworkAttachmentDefinitions du namespace (Multus), ou le réseau du pod (NAT derrière l'IP du pod) si la VM ne l'a
pas. La MAC libre suivante est proposée, comme dans l'assistant ; le modèle est virtio, ou celui du profil d'OS.

KubeVirt ne branche une carte réseau dans une VM en marche qu'en la déplaçant dans un nouveau pod : sur place là où
tourne le contrôleur de réseaux dynamiques de Multus, sinon par une **migration à chaud** vers un autre nœud. La
fenêtre propose **Migrer maintenant** quand la VM peut bouger ; sinon (un seul nœud, ou une VM non migrable) la
carte arrive au **prochain redémarrage**, avec **Redémarrer maintenant** ou **Plus tard**. Tant qu'elle n'est pas
dans l'invité, la carte Réseau l'indique **en attente**. L'invité doit ensuite la configurer : la fenêtre se termine
par un fichier netplan pour Ubuntu (adresse statique, ou DHCP), associé à la MAC.

La corbeille d'une interface la retire. Une interface pontée est **débranchée à chaud** : l'invité la perd tout de
suite, la branche réseau du pod part au prochain redémarrage ou à la prochaine migration, puis KubeVirt la retire
de la VM (la carte l'indique **retirée** entre-temps). Toute autre interface (le réseau du pod) part au prochain
redémarrage. La fenêtre prévient avant de retirer la seule interface de la VM ou son réseau du pod. Les deux
demandent le droit de modifier la VM.

<a id="migrate"></a>
### Migration à chaud

**⋯ → Migrer** déplace une VM en marche vers un autre nœud sans l'arrêter. KubeVirt copie la mémoire de la VM
pendant qu'elle tourne, puis met la VM en pause un instant pour basculer. Les disques que seul le nœud actuel peut
atteindre, comme les disques conteneur ou les volumes locaux, sont copiés aussi, ce qui prend plus de temps. Dans
la fenêtre, vous choisissez :

- **N'importe quel nœud** : l'ordonnanceur choisit le nœud.
- **Un nœud précis** : chaque nœud qui ne peut pas recevoir la VM est grisé, avec la raison : *Nœud actuel*,
  *Cordonné*, *Pas prêt*, *KubeVirt n'y fait pas tourner de VM*, un sélecteur de nœud que le nœud ne satisfait
  pas, ou un taint que la VM ne tolère pas.

La fenêtre refuse de lancer la migration quand :

- la VM ne peut pas migrer (la ligne *Migration à chaud* de sa page dit pourquoi) ;
- une migration de la VM est déjà en cours ;
- le cluster n'a qu'un seul nœud.

Pendant le déplacement, un bandeau sur la page de la VM montre :

- les nœuds source et cible, et le temps écoulé ;
- les étapes de la migration (en file, placement de la cible, préparation, copie) ;
- tant que le pod cible attend d'être placé, la raison donnée par l'ordonnanceur. KubeVirt abandonne au bout de
  5 minutes par défaut.

**Annuler** arrête la migration, et la VM reste où elle était. Ensuite, le bandeau donne le résultat (migrée, avec
la durée ; échouée, avec la raison ; ou annulée) pendant 15 minutes, ou jusqu'à ce que vous le fermiez.

Pour migrer, il faut le droit de modifier la VM. Pour suivre et annuler une migration, il faut le droit de voir et
de supprimer les VirtualMachineInstanceMigrations. Les rôles VM de KorePilot donnent les deux.

<a id="images"></a>
## Images

La page Images conserve des images disque dans KorePilot, prêtes à devenir des disques de VM sans S3.

- **Téléversez** une image, ou déposez-la sur la page : `.img`, `.qcow2`, `.iso`, `.vhd`, `.vhdx`, `.vmdk`, ou un
  `.gz` / `.xz` de l'un d'eux. Gardez la page ouverte jusqu'à la fin de l'envoi : un envoi interrompu repart de
  zéro.
- Envoyer un nom qui existe déjà le **remplace** ; les disques déjà créés depuis l'ancienne gardent leur copie.
- Le **+** d'une ligne crée un **nouveau DataVolume depuis cette image** ; la source *URL HTTP(S) (images KorePilot)*
  de l'assistant les propose aussi.
- **Supprimer** efface l'image. Les disques déjà créés depuis elle gardent leurs données, mais les imports en
  cours échouent.

Envoyer et supprimer nécessitent le droit de créer des DataVolumes. Si la page indique que le dépôt d'images est
désactivé, adressez-vous à votre administrateur.

Votre administrateur choisit où sont conservés images et artefacts : sur un volume, ou dans un bucket S3 (RustFS,
MinIO…). Rien ne change sur ces pages dans un cas comme dans l'autre.

<a id="artifacts"></a>
## Artefacts

La page Artefacts garde des fichiers que KorePilot distribue à **tout le monde** en HTTP simple : bases antivirus
(par ex. `main.cvd` et `daily.cvd` de ClamAV), flux CVE et de vulnérabilités, installeurs, paquets de
configuration. Contrairement aux images, ils sont rangés dans des dossiers.

- **Envoyer des fichiers** (plusieurs à la fois), ou déposez-les sur la page. Ils vont dans le dossier ouvert.
  **Nouveau dossier** en ouvre un vide ; il est créé avec le premier fichier que vous y envoyez.
- Un nom qui existe est ignoré, sauf si vous cochez **Remplacer**. Les clients ne reçoivent jamais un fichier à
  moitié envoyé : il n'apparaît qu'une fois complet.
- Chaque ligne a deux adresses à copier, pour le même fichier : **Dans le cluster**
  (`http://korepilot.<namespace>.svc/artifacts/…`, pour les pods et les VM du cluster) et **Externe** (l'adresse
  de cette page suivie de `/artifacts/…`). L'adresse d'un dossier affiche une liste simple (pratique pour
  `wget -r` ou un navigateur). Les téléchargements se font sans connexion et peuvent reprendre (HTTP Range).
- **Supprimer** retire un fichier, ou un dossier et tout son contenu. Un dossier disparaît dès qu'il est vide.
- **Depuis un script** montre la commande `curl` qui envoie ou remplace un fichier avec un jeton Kubernetes, pour
  mettre à jour une base antivirus chaque nuit par exemple :

  ```bash
  curl -fT daily.cvd -H "Authorization: Bearer $TOKEN" "https://<KorePilot>/api/artifacts/clamav/daily.cvd?overwrite=1"
  ```

La page indique ce que sont certains fichiers, sous leur nom :

- Bases **ClamAV** (`main.cvd`, `daily.cvd`, `bytecode.cvd`, et `.cld`) : version, signatures, date de
  construction, et si le fichier est intact (son MD5). Une `daily` de plus de 7 jours est marquée **périmée** :
  clamd le signale.
- Bases **Trivy** : `db.tar.gz` et `javadb.tar.gz` telles que `oras pull` les récupère de
  `ghcr.io/aquasecurity/trivy-db:2` et `trivy-java-db:1`, ou un `metadata.json`. Vous voyez le schéma, la date de
  mise à jour de la base, sa taille décompressée, et la date de la suivante. Une fois une base plus récente publiée,
  Trivy a besoin de `--skip-db-update` pour utiliser celle-ci.
- Règles **Suricata** : un fichier `.rules`, ou une archive de règles comme `emerging.rules.tar.gz` d'ET Open.
  Vous voyez les règles actives et désactivées, le nombre de fichiers de règles, et la date de la mise à jour de
  règle la plus récente. Un `version.txt` affiche son numéro (la révision du jeu de règles ET Open).
- Un fichier accompagné d'un `<nom>.md5` (comme ET Open les publie) est vérifié : **MD5 OK**, ou **MD5 différent**
  quand le fichier est abîmé ou incomplet.

Les grosses archives prennent quelques secondes à lire (*Lecture…*). Un dossier qui contient ces fichiers montre
aussi comment les clients s'en servent : les lignes de `freshclam.conf` pour ClamAV, les commandes qui
décompressent une base Trivy dans le cache de Trivy et scannent avec, et la commande `suricata-update`.

Les fichiers ne sont jamais affichés comme des pages web (un `.html` envoyé se télécharge comme un fichier).
Envoyer et supprimer demandent le droit de gérer les artefacts, qu'ont les administrateurs ; les utilisateurs
d'un tenant peuvent seulement consulter. Si la page indique que le dépôt d'artefacts est désactivé,
demandez à votre administrateur.

<a id="sizes"></a>
## Tailles et profils

Liste ce que proposent l'assistant et *Modifier…* (les préférences, l'assistant seul) :

- **Tailles** (instancetypes) : vCPU et mémoire, par série. Filtrez par série ou par nom.
- **Préférences** (profils d'OS) : bus disque, modèle de carte réseau, firmware, et ressources minimales dont
  l'OS a besoin.

Cliquez sur une ligne pour voir sa définition complète et les VM qui l'utilisent. Si les deux listes sont vides,
les instancetypes communs de KubeVirt ne sont pas activés sur le cluster : l'assistant ne propose alors que
*Personnalisée*.

<a id="nodes"></a>
## Nœuds

La page Nœuds liste les machines du cluster : si elles **peuvent faire tourner des VM**, leur CPU et leur mémoire
(capacité, utilisation actuelle, et part donnée aux VM), et les GPU tenus par des VM sur le total de chaque
nœud.

Cliquez sur un nœud pour ses détails : ressources, **VM qui y tournent**, modèles et fonctions CPU (qui
déterminent où une VM d'un modèle de CPU donné peut tourner ou migrer), cartes réseau, conditions, taints et
événements. Un nœud *Cordonné* n'accepte plus de nouvelles VM.

<a id="network"></a>
## Réseau

- **Topologie** : un schéma des réseaux et des VM qui y sont reliées ; cliquez sur une VM pour l'ouvrir.
- **Réseaux** : le réseau des pods et les réseaux supplémentaires sur lesquels les VM peuvent être pontées
  (NetworkAttachmentDefinitions), avec leur sous-réseau. **Afficher la config CNI** montre la configuration
  brute.
- **Interfaces des VM** : chaque carte réseau de VM avec son réseau, sa MAC et ses adresses IP.
- **Services** et **Politiques réseau** : comment joindre les VM sur le réseau des pods, et quel trafic est
  autorisé.

<a id="kubernetes"></a>
## Charges de travail Kubernetes

Choisissez **Kubernetes** en haut de la barre latérale pour voir ce qui tourne d'autre sur le cluster :
Deployments, StatefulSets, DaemonSets, Jobs, CronJobs et Pods. Choisissez un namespace en haut à droite, ou
gardez *Tous les namespaces*, et filtrez par nom ou par image. Cliquez sur
**Âge** dans l'en-tête d'une liste pour la trier : les plus récents d'abord, puis les plus anciens, puis l'ordre
habituel. Les autres listes avec un âge (disques, réseaux, services, snapshots…) font de même.

Cliquez sur un nom pour ouvrir sa page : état, pods, conteneurs, conditions, labels et événements. **YAML**
montre sa définition, que vous pouvez [modifier](#yaml) si votre compte en a le droit.

| Action | Effet |
|---|---|
| **Journaux** | Sur un pod : ses 1000 dernières lignes, puis les nouvelles au fil de l'eau. Remontez pour ne plus suivre. Choisissez le conteneur s'il y en a plusieurs ; **Exécution précédente** montre les journaux d'avant son dernier redémarrage, utile après un plantage. |
| **Redémarrer** | Deployments, StatefulSets, DaemonSets : remplace les pods progressivement, comme `kubectl rollout restart`. |
| **Mettre à l'échelle** | Deployments, StatefulSets : fixe le nombre de pods. 0 les arrête tous. |

Chaque VM en marche a son propre pod (`virt-launcher-…`). La liste des Pods les masque ; cochez **Afficher les
pods de VM** pour les voir.

Les journaux, le redémarrage et la mise à l'échelle demandent des droits que votre administrateur ne vous a
peut-être pas donnés.

<a id="kubernetes-network"></a>
### Services et gateways

**Services et gateways**, sous *Réseau* dans la barre latérale, montre comment le trafic atteint les charges de
travail du namespace (ou de tous les namespaces). Les objets Ingress ne sont pas affichés.

- **Topologie** : gateways → services → les charges de travail derrière eux (Deployments, StatefulSets,
  DaemonSets, VM, pods seuls), avec le nombre de leurs pods prêts. Un trait rouge signifie qu'aucun ne l'est.
  Cliquez sur une gateway ou un service pour son YAML, sur une charge de travail pour sa page. Au-delà de 40
  services, choisissez un namespace ou filtrez par nom.
- **Gateways** : leur classe, leurs adresses, leurs listeners (protocole, port, nom d'hôte) et leur état. Un
  listener en rouge a un problème : survolez-le pour la raison.
- **Routes** : les HTTPRoutes et GRPCRoutes, les gateways auxquelles elles s'attachent et si chacune les a
  acceptées, leurs noms d'hôte, et chaque règle sous la forme *correspondances → backends*.
- **Services** : type, IP de cluster, adresse externe (*en attente* tant qu'un LoadBalancer n'en a pas), ports,
  pods prêts, et les gateways qui y routent.

Les sections *Gateways* et *Routes* demandent la Gateway API (`gateway.networking.k8s.io`) sur le cluster ;
sans elle, la page l'indique et ne montre que les services. La page se rafraîchit toutes les 10 secondes.

<a id="windows"></a>
## VM Windows

1. Envoyez l'image disque Windows sur la page [Images](#images) (`.vhd`, `.vhdx`, `.vmdk` et `.qcow2` sont
   acceptés tels quels).
2. Dans l'assistant, choisissez un profil Windows **sans** `.virtio` (par ex. `windows.2k25` : Windows a les
   pilotes de son disque et de sa carte réseau), un disque racine au moins aussi grand que l'image, et gardez le
   **CD de pilotes virtio-win**.
3. Démarrez la VM et ouvrez **VNC** : définissez-y le mot de passe Administrateur et l'adresse IP (il n'y a pas
   de cloud-init).
4. Dans Windows, lancez `virtio-win-guest-tools.exe` depuis le CD de pilotes (pilotes et agent invité), puis
   faites démarrer le pilote de disque virtio au boot : `sc.exe config viostor start= boot`.
5. Passez la VM au profil `.virtio`, plus rapide, et redémarrez-la. La console ne change pas les profils d'OS
   (un invité sans les pilotes ne démarrerait plus) : demandez à votre administrateur ou utilisez `kubectl` :
   `kubectl patch vm <nom> -n <namespace> --type merge -p '{"spec":{"preference":{"name":"windows.2k25.virtio"}}}'`,
   puis **Redémarrer** sur la page de la VM. La carte réseau devient un nouvel adaptateur : redéfinissez son IP
   statique. Si Windows s'arrête avec `INACCESSIBLE_BOOT_DEVICE`, remettez le profil précédent de la même façon.

La **Console** série reste vide tant qu'EMS n'est pas activé dans l'invité (`bcdedit /ems {current} on`) ; VNC
fonctionne toujours.

<a id="troubleshooting"></a>
## Dépannage

| Ce que vous voyez | Ce qu'il faut vérifier |
|---|---|
| Une VM reste *Provisioning* ou *WaitingForVolumeBinding* | Son disque est encore en import : voyez sa progression et ses événements sur la page [Stockage](#storage). |
| Une VM reste *Scheduling* / *ErrorUnschedulable* | Aucun nœud n'a assez de CPU, de mémoire ou de GPU libres, ou le modèle de CPU ne correspond pas : voyez les événements de la VM et la page [Nœuds](#nodes). |
| Un import échoue | Événements du DataVolume sur la page [Stockage](#storage) : mauvaise URL, clés S3 manquantes, ou disque plus petit que l'image. |
| Carte *OS invité* vide, *Geler* ou *Redémarrer l'invité* indisponibles | L'agent invité QEMU ne tourne pas. Dans la VM : `sudo apt-get update && sudo apt-get install -y qemu-guest-agent && sudo systemctl enable --now qemu-guest-agent` (les nouvelles VM l'obtiennent de l'assistant). |
| *Migrer* grisé | La ligne *Migration à chaud* de la page de la VM dit pourquoi (souvent un disque qui n'est pas ReadWriteMany, ou un CPU *host-passthrough*). |
| `403 Forbidden` | Votre jeton n'autorise pas cette action : adressez-vous à votre administrateur. |
| Renvoyé à la page de connexion | Votre jeton a expiré : connectez-vous avec un nouveau. |
