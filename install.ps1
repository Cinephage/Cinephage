<#
Installs Cinephage and, if wanted, a download client and a media server.

    irm https://raw.githubusercontent.com/Cinephage/Cinephage/main/install.ps1 | iex

Running it again updates what it installed. It must keep working in the Windows
PowerShell 5.1 that every Windows has, and stay pure ASCII: accents are written
as \uXXXX, because 5.1 reads a file without a byte order mark in the old code page.

An answer given in the environment is not asked for: CINEPHAGE_MEDIA,
CINEPHAGE_CLIENT, CINEPHAGE_SERVER, and CINEPHAGE_YES=1 to skip the summary.
CINEPHAGE_MOVIES, CINEPHAGE_TV, CINEPHAGE_MUSIC and CINEPHAGE_DOWNLOADS keep these
folders apart.
CINEPHAGE_DIR and CINEPHAGE_IMAGE change the install folder and the image, and
CINEPHAGE_LANG the language (en, fr, de, es, ru), otherwise that of Windows.
#>

& {
	$ErrorActionPreference = 'Stop'

	$messages = @{
		en = @{
			Welcome          = 'Cinephage installer'
			WelcomeText      = 'Three questions, then everything installs by itself.'
			AskFolder        = 'Where should movies and series be kept?'
			AskFolderHelp    = 'One main folder, with movies, series, music and downloads each in a folder inside it. If you already have D:\\Media\\Movies and D:\\Media\\TV, choose D:\\Media.'
			FolderEnterKey   = 'Enter'
			FolderEnter      = 'use {0}'
			FolderChoose     = 'choose another folder'
			FolderType       = 'or type a path'
			FolderAnswer     = 'Your choice'
			FolderInvalid    = 'This folder cannot be used: {0}'
			FolderNeedsDrive = 'the path must start with a drive, such as D:\\Movies'
			FolderNoDrive    = 'there is no drive {0}'
			FolderNetwork    = '{0} is a network drive, which Docker Desktop cannot use. Choose a drive of this computer.'
			AskClient        = 'Which program should download?'
			AskServer        = 'Which program should play your library on your TV and phone?'
			Recommended      = 'recommended'
			Torrents         = 'torrents'
			Usenet           = 'Usenet, needs a paid subscription'
			None             = 'None, or I already have one'
			JellyfinHelp     = 'free, set up for you'
			PlexHelp         = 'needs a Plex account'
			EmbyHelp         = 'some features are paid'
			AskNumber        = 'Your choice (1 to {0}, Enter for 1)'
			Summary          = 'Summary'
			OneFolder        = 'One folder for everything'
			SeparateFolders  = 'Separate folders for movies, series, music and downloads'
			OneFolderHelp    = 'A downloaded movie takes its space only once, even while it is still seeding.'
			SeparateHelp     = 'For folders on several disks. Careful: each download is copied to the library. It takes longer, and twice the space for as long as it is kept for seeding.'
			Movies           = 'Movies'
			Series           = 'Series'
			Music            = 'Music'
			AskMusic         = 'Music, if you have any'
			Downloads        = 'Downloads folder'
			FolderTwice      = 'it is already chosen for something else'
			SummaryFolder    = 'Movies and series'
			SummaryClient    = 'Downloads'
			SummaryServer    = 'Playback'
			SummaryInstall   = 'Settings'
			NoneShort        = 'none'
			Cancelled        = 'Nothing was installed.'
			DockerMissing    = 'Cinephage runs inside Docker Desktop, which is not installed on this computer.'
			DockerAsk        = 'Install Docker Desktop now? You accept its terms of use (docker.com/legal), and it is free for personal use. (Y/n)'
			DockerNoWinget   = 'Install Docker Desktop from https://www.docker.com/products/docker-desktop, then run this command again.'
			DockerInstalling = 'Installing Docker Desktop. Windows may ask for your permission...'
			DockerFailed     = 'Docker Desktop could not be installed. Install it from https://www.docker.com/products/docker-desktop, then run this command again.'
			DockerStarting   = 'Starting Docker Desktop. This can take a few minutes...'
			DockerRestart    = 'Docker Desktop is not ready yet. Restart the computer, open Docker Desktop and accept its terms if it asks, then run this command again.'
			DockerLinux      = 'Docker Desktop is set to Windows containers. Right-click its icon near the clock, choose "Switch to Linux containers", then run this command again.'
			OtherInstall     = 'Cinephage is already installed another way on this computer (a container named "cinephage"). Nothing was changed.'
			OldFound         = 'An earlier install of Cinephage left its accounts and settings on this computer.'
			OldKeep          = 'Use them again'
			OldKeepHelp      = 'You get your accounts, passwords and settings back.'
			OldErase         = 'Start from scratch'
			OldEraseHelp     = 'The accounts and settings are erased for good. Your movies and series stay.'
			OldSure          = 'Erase the accounts and settings for good? (y/N)'
			OldErasing       = 'Erasing the old settings...'
			PortBusy         = 'Port {0} is already used by another program. Close that program or restart the computer, then run the same command again.'
			Updating         = 'Settings found in {0}. Updating and starting...'
			ActionInstall    = 'Install and start'
			ActionFiles      = 'Only create docker-compose.yaml and .env, without starting anything'
			ActionFolder     = 'Save these files and the settings in another folder'
			ActionCancel     = 'Cancel'
			FolderHasFiles   = 'it already contains a docker-compose.yaml or .env file'
			FilesDone        = 'The files are ready!'
			FilesStart       = 'To start, run the same command again, or these:'
			Preparing        = 'Downloading Cinephage. The first time takes a few minutes...'
			Downloading      = 'Downloading the programs...'
			Configuring      = 'Connecting the programs to each other...'
			PlexClaim        = 'To link Plex to your account, open https://www.plex.tv/claim, sign in and copy the code.'
			PlexAsk          = 'Paste the code here within 4 minutes (Enter to do it later)'
			Starting         = 'Starting...'
			Waiting          = 'Cinephage is getting ready...'
			StepFailed       = 'This step failed. The lines above say why. You can run this command again safely.'
			NotReady         = 'Cinephage is taking longer than expected. Wait a little, then open {0}'
			Done             = 'Cinephage is ready!'
			DoneOpen         = 'Continue in your browser'
			DoneNetwork      = 'From another device at home'
			DoneLogin        = 'Login for {0}'
			DoneUser         = 'User name'
			DonePassword     = 'Password'
			DoneSaved        = 'This login is also saved in {0}'
			DoneUpdate       = 'To update later, run the same command again.'
		}
		fr = @{
			Welcome          = 'Installation de Cinephage'
			WelcomeText      = 'Trois questions, puis tout s''installe tout seul.'
			AskFolder        = 'O\u00f9 ranger les films et les s\u00e9ries ?'
			AskFolderHelp    = 'Un seul dossier principal : les films, les s\u00e9ries, la musique et les t\u00e9l\u00e9chargements y auront chacun leur sous-dossier. Si vous avez d\u00e9j\u00e0 D:\\M\u00e9dias\\Films et D:\\M\u00e9dias\\S\u00e9ries, choisissez D:\\M\u00e9dias.'
			FolderEnterKey   = 'Entr\u00e9e'
			FolderEnter      = 'utiliser {0}'
			FolderChoose     = 'choisir un autre dossier'
			FolderType       = 'ou tapez un chemin'
			FolderAnswer     = 'Votre choix'
			FolderInvalid    = 'Ce dossier ne peut pas \u00eatre utilis\u00e9 : {0}'
			FolderNeedsDrive = 'le chemin doit commencer par un disque, par exemple D:\\Films'
			FolderNoDrive    = 'il n''y a pas de disque {0}'
			FolderNetwork    = '{0} est un lecteur r\u00e9seau, que Docker Desktop ne peut pas utiliser. Choisissez un disque de cet ordinateur.'
			AskClient        = 'Quel programme doit t\u00e9l\u00e9charger ?'
			AskServer        = 'Quel programme doit lire votre biblioth\u00e8que sur la TV et le t\u00e9l\u00e9phone ?'
			Recommended      = 'conseill\u00e9'
			Torrents         = 'torrents'
			Usenet           = 'Usenet, demande un abonnement payant'
			None             = 'Aucun, ou j''en ai d\u00e9j\u00e0 un'
			JellyfinHelp     = 'gratuit, configur\u00e9 pour vous'
			PlexHelp         = 'demande un compte Plex'
			EmbyHelp         = 'certaines fonctions sont payantes'
			AskNumber        = 'Votre choix (1 \u00e0 {0}, Entr\u00e9e pour 1)'
			Summary          = 'R\u00e9sum\u00e9'
			OneFolder        = 'Un seul dossier pour tout'
			SeparateFolders  = 'Des dossiers s\u00e9par\u00e9s pour les films, les s\u00e9ries, la musique et les t\u00e9l\u00e9chargements'
			OneFolderHelp    = 'Un film t\u00e9l\u00e9charg\u00e9 ne prend sa place qu''une fois, m\u00eame pendant son partage (seed).'
			SeparateHelp     = 'Pour des dossiers sur plusieurs disques. Attention : chaque t\u00e9l\u00e9chargement est copi\u00e9 vers la biblioth\u00e8que. C''est plus long, et il prend deux fois sa place tant qu''il est gard\u00e9 pour le partage (seed).'
			Movies           = 'Films'
			Series           = 'S\u00e9ries'
			Music            = 'Musique'
			AskMusic         = 'Musique, si vous en avez'
			Downloads        = 'Dossier des t\u00e9l\u00e9chargements'
			FolderTwice      = 'il est d\u00e9j\u00e0 choisi pour autre chose'
			SummaryFolder    = 'Films et s\u00e9ries'
			SummaryClient    = 'T\u00e9l\u00e9chargement'
			SummaryServer    = 'Lecture'
			SummaryInstall   = 'R\u00e9glages'
			NoneShort        = 'aucun'
			Cancelled        = 'Rien n''a \u00e9t\u00e9 install\u00e9.'
			DockerMissing    = 'Cinephage fonctionne dans Docker Desktop, qui n''est pas install\u00e9 sur cet ordinateur.'
			DockerAsk        = 'Installer Docker Desktop maintenant ? Vous acceptez ses conditions d''utilisation (docker.com/legal), et il est gratuit pour un usage personnel. (O/n)'
			DockerNoWinget   = 'Installez Docker Desktop depuis https://www.docker.com/products/docker-desktop, puis relancez cette commande.'
			DockerInstalling = 'Installation de Docker Desktop. Windows peut demander votre autorisation...'
			DockerFailed     = 'Docker Desktop n''a pas pu \u00eatre install\u00e9. Installez-le depuis https://www.docker.com/products/docker-desktop, puis relancez cette commande.'
			DockerStarting   = 'D\u00e9marrage de Docker Desktop. Cela peut prendre quelques minutes...'
			DockerRestart    = 'Docker Desktop n''est pas encore pr\u00eat. Red\u00e9marrez l''ordinateur, ouvrez Docker Desktop et acceptez ses conditions s''il le demande, puis relancez cette commande.'
			DockerLinux      = 'Docker Desktop est r\u00e9gl\u00e9 sur les conteneurs Windows. Clic droit sur son ic\u00f4ne pr\u00e8s de l''horloge, \u00ab Switch to Linux containers \u00bb, puis relancez cette commande.'
			OtherInstall     = 'Cinephage est d\u00e9j\u00e0 install\u00e9 autrement sur cet ordinateur (un conteneur nomm\u00e9 \u00ab cinephage \u00bb). Rien n''a \u00e9t\u00e9 chang\u00e9.'
			OldFound         = 'Une installation pr\u00e9c\u00e9dente de Cinephage a laiss\u00e9 ses comptes et ses r\u00e9glages sur cet ordinateur.'
			OldKeep          = 'Les reprendre'
			OldKeepHelp      = 'Vous retrouvez vos comptes, vos mots de passe et vos r\u00e9glages.'
			OldErase         = 'Repartir de z\u00e9ro'
			OldEraseHelp     = 'Les comptes et les r\u00e9glages sont effac\u00e9s pour toujours. Vos films et vos s\u00e9ries restent.'
			OldSure          = 'Effacer pour toujours les comptes et les r\u00e9glages ? (o/N)'
			OldErasing       = 'Effacement des anciens r\u00e9glages...'
			PortBusy         = 'Le port {0} est d\u00e9j\u00e0 pris par un autre programme. Fermez ce programme ou red\u00e9marrez l''ordinateur, puis relancez la m\u00eame commande.'
			Updating         = 'R\u00e9glages trouv\u00e9s dans {0}. Mise \u00e0 jour et d\u00e9marrage...'
			ActionInstall    = 'Installer et d\u00e9marrer'
			ActionFiles      = 'Cr\u00e9er seulement docker-compose.yaml et .env, sans rien d\u00e9marrer'
			ActionFolder     = 'Enregistrer ces fichiers et les r\u00e9glages dans un autre dossier'
			ActionCancel     = 'Annuler'
			FolderHasFiles   = 'il contient d\u00e9j\u00e0 un fichier docker-compose.yaml ou .env'
			FilesDone        = 'Les fichiers sont pr\u00eats !'
			FilesStart       = 'Pour d\u00e9marrer, relancez la m\u00eame commande, ou celles-ci :'
			Preparing        = 'T\u00e9l\u00e9chargement de Cinephage. La premi\u00e8re fois prend quelques minutes...'
			Downloading      = 'T\u00e9l\u00e9chargement des programmes...'
			Configuring      = 'R\u00e9glage des programmes entre eux...'
			PlexClaim        = 'Pour relier Plex \u00e0 votre compte, ouvrez https://www.plex.tv/claim, connectez-vous et copiez le code.'
			PlexAsk          = 'Collez le code ici dans les 4 minutes (Entr\u00e9e pour le faire plus tard)'
			Starting         = 'D\u00e9marrage...'
			Waiting          = 'Cinephage se pr\u00e9pare...'
			StepFailed       = 'Cette \u00e9tape a \u00e9chou\u00e9. Les lignes au-dessus disent pourquoi. Vous pouvez relancer cette commande sans risque.'
			NotReady         = 'Cinephage met plus de temps que pr\u00e9vu. Patientez un peu, puis ouvrez {0}'
			Done             = 'Cinephage est pr\u00eat !'
			DoneOpen         = 'Continuez dans votre navigateur'
			DoneNetwork      = 'Depuis un autre appareil de la maison'
			DoneLogin        = 'Connexion \u00e0 {0}'
			DoneUser         = 'Nom d''utilisateur'
			DonePassword     = 'Mot de passe'
			DoneSaved        = 'Ces identifiants sont aussi gard\u00e9s dans {0}'
			DoneUpdate       = 'Pour mettre \u00e0 jour plus tard, relancez la m\u00eame commande.'
		}
		de = @{
			Welcome          = 'Cinephage-Installation'
			WelcomeText      = 'Drei Fragen, dann installiert sich alles von selbst.'
			AskFolder        = 'Wo sollen Filme und Serien gespeichert werden?'
			AskFolderHelp    = 'Ein einziger Hauptordner: Filme, Serien, Musik und Downloads bekommen darin je einen Unterordner. Wenn Sie schon D:\\Medien\\Filme und D:\\Medien\\Serien haben, w\u00e4hlen Sie D:\\Medien.'
			FolderEnterKey   = 'Enter'
			FolderEnter      = '{0} verwenden'
			FolderChoose     = 'einen anderen Ordner w\u00e4hlen'
			FolderType       = 'oder einen Pfad eingeben'
			FolderAnswer     = 'Ihre Wahl'
			FolderInvalid    = 'Dieser Ordner kann nicht verwendet werden: {0}'
			FolderNeedsDrive = 'der Pfad muss mit einem Laufwerk beginnen, zum Beispiel D:\\Filme'
			FolderNoDrive    = 'es gibt kein Laufwerk {0}'
			FolderNetwork    = '{0} ist ein Netzlaufwerk, das Docker Desktop nicht verwenden kann. W\u00e4hlen Sie ein Laufwerk dieses Computers.'
			AskClient        = 'Welches Programm soll herunterladen?'
			AskServer        = 'Welches Programm soll Ihre Bibliothek auf TV und Handy abspielen?'
			Recommended      = 'empfohlen'
			Torrents         = 'Torrents'
			Usenet           = 'Usenet, braucht ein kostenpflichtiges Abo'
			None             = 'Keines, oder ich habe schon eines'
			JellyfinHelp     = 'kostenlos, wird f\u00fcr Sie eingerichtet'
			PlexHelp         = 'braucht ein Plex-Konto'
			EmbyHelp         = 'einige Funktionen sind kostenpflichtig'
			AskNumber        = 'Ihre Wahl (1 bis {0}, Enter f\u00fcr 1)'
			Summary          = '\u00dcbersicht'
			OneFolder        = 'Ein einziger Ordner f\u00fcr alles'
			SeparateFolders  = 'Getrennte Ordner f\u00fcr Filme, Serien, Musik und Downloads'
			OneFolderHelp    = 'Ein geladener Film belegt seinen Platz nur einmal, auch solange er noch geteilt wird (Seeding).'
			SeparateHelp     = 'F\u00fcr Ordner auf mehreren Festplatten. Achtung: Jeder Download wird in die Bibliothek kopiert. Das dauert l\u00e4nger, und er belegt doppelt Platz, solange er zum Teilen (Seeding) behalten wird.'
			Movies           = 'Filme'
			Series           = 'Serien'
			Music            = 'Musik'
			AskMusic         = 'Musik, falls vorhanden'
			Downloads        = 'Download-Ordner'
			FolderTwice      = 'er ist schon f\u00fcr etwas anderes gew\u00e4hlt'
			SummaryFolder    = 'Filme und Serien'
			SummaryClient    = 'Downloads'
			SummaryServer    = 'Wiedergabe'
			SummaryInstall   = 'Einstellungen'
			NoneShort        = 'keines'
			Cancelled        = 'Es wurde nichts installiert.'
			DockerMissing    = 'Cinephage l\u00e4uft in Docker Desktop, das auf diesem Computer nicht installiert ist.'
			DockerAsk        = 'Docker Desktop jetzt installieren? Sie akzeptieren die Nutzungsbedingungen (docker.com/legal); f\u00fcr private Nutzung ist es kostenlos. (J/n)'
			DockerNoWinget   = 'Installieren Sie Docker Desktop von https://www.docker.com/products/docker-desktop und f\u00fchren Sie diesen Befehl dann erneut aus.'
			DockerInstalling = 'Docker Desktop wird installiert. Windows fragt eventuell nach Ihrer Erlaubnis...'
			DockerFailed     = 'Docker Desktop konnte nicht installiert werden. Installieren Sie es von https://www.docker.com/products/docker-desktop und f\u00fchren Sie diesen Befehl dann erneut aus.'
			DockerStarting   = 'Docker Desktop wird gestartet. Das kann einige Minuten dauern...'
			DockerRestart    = 'Docker Desktop ist noch nicht bereit. Starten Sie den Computer neu, \u00f6ffnen Sie Docker Desktop, akzeptieren Sie bei Nachfrage die Bedingungen und f\u00fchren Sie diesen Befehl dann erneut aus.'
			DockerLinux      = 'Docker Desktop ist auf Windows-Container eingestellt. Klicken Sie mit rechts auf das Symbol neben der Uhr, w\u00e4hlen Sie "Switch to Linux containers" und f\u00fchren Sie diesen Befehl dann erneut aus.'
			OtherInstall     = 'Cinephage ist auf diesem Computer schon auf andere Weise installiert (ein Container namens "cinephage"). Es wurde nichts ge\u00e4ndert.'
			OldFound         = 'Eine fr\u00fchere Installation von Cinephage hat ihre Konten und Einstellungen auf diesem Computer hinterlassen.'
			OldKeep          = 'Weiterverwenden'
			OldKeepHelp      = 'Ihre Konten, Passw\u00f6rter und Einstellungen sind wieder da.'
			OldErase         = 'Neu anfangen'
			OldEraseHelp     = 'Konten und Einstellungen werden f\u00fcr immer gel\u00f6scht. Ihre Filme und Serien bleiben.'
			OldSure          = 'Konten und Einstellungen f\u00fcr immer l\u00f6schen? (j/N)'
			OldErasing       = 'Alte Einstellungen werden gel\u00f6scht...'
			PortBusy         = 'Der Port {0} wird schon von einem anderen Programm benutzt. Schlie\u00dfen Sie dieses Programm oder starten Sie den Computer neu, und f\u00fchren Sie dann denselben Befehl erneut aus.'
			Updating         = 'Einstellungen in {0} gefunden. Aktualisierung und Start...'
			ActionInstall    = 'Installieren und starten'
			ActionFiles      = 'Nur docker-compose.yaml und .env erstellen, ohne etwas zu starten'
			ActionFolder     = 'Diese Dateien und die Einstellungen in einem anderen Ordner speichern'
			ActionCancel     = 'Abbrechen'
			FolderHasFiles   = 'er enth\u00e4lt schon eine Datei docker-compose.yaml oder .env'
			FilesDone        = 'Die Dateien sind bereit!'
			FilesStart       = 'Zum Starten f\u00fchren Sie denselben Befehl erneut aus oder diese:'
			Preparing        = 'Cinephage wird heruntergeladen. Beim ersten Mal dauert das einige Minuten...'
			Downloading      = 'Die Programme werden heruntergeladen...'
			Configuring      = 'Die Programme werden miteinander verbunden...'
			PlexClaim        = 'Um Plex mit Ihrem Konto zu verbinden, \u00f6ffnen Sie https://www.plex.tv/claim, melden Sie sich an und kopieren Sie den Code.'
			PlexAsk          = 'F\u00fcgen Sie den Code innerhalb von 4 Minuten hier ein (Enter, um es sp\u00e4ter zu tun)'
			Starting         = 'Start...'
			Waiting          = 'Cinephage bereitet sich vor...'
			StepFailed       = 'Dieser Schritt ist fehlgeschlagen. Die Zeilen dar\u00fcber nennen den Grund. Sie k\u00f6nnen diesen Befehl gefahrlos erneut ausf\u00fchren.'
			NotReady         = 'Cinephage braucht l\u00e4nger als erwartet. Warten Sie etwas und \u00f6ffnen Sie dann {0}'
			Done             = 'Cinephage ist bereit!'
			DoneOpen         = 'Weiter geht es im Browser'
			DoneNetwork      = 'Von einem anderen Ger\u00e4t im Haus'
			DoneLogin        = 'Anmeldung f\u00fcr {0}'
			DoneUser         = 'Benutzername'
			DonePassword     = 'Passwort'
			DoneSaved        = 'Diese Zugangsdaten stehen auch in {0}'
			DoneUpdate       = 'Zum Aktualisieren f\u00fchren Sie sp\u00e4ter denselben Befehl erneut aus.'
		}
		es = @{
			Welcome          = 'Instalaci\u00f3n de Cinephage'
			WelcomeText      = 'Tres preguntas y todo se instala solo.'
			AskFolder        = '\u00bfD\u00f3nde guardar las pel\u00edculas y las series?'
			AskFolderHelp    = 'Una sola carpeta principal: las pel\u00edculas, las series, la m\u00fasica y las descargas tendr\u00e1n cada una su subcarpeta. Si ya tiene D:\\Medios\\Pel\u00edculas y D:\\Medios\\Series, elija D:\\Medios.'
			FolderEnterKey   = 'Intro'
			FolderEnter      = 'usar {0}'
			FolderChoose     = 'elegir otra carpeta'
			FolderType       = 'o escriba una ruta'
			FolderAnswer     = 'Su elecci\u00f3n'
			FolderInvalid    = 'No se puede usar esta carpeta: {0}'
			FolderNeedsDrive = 'la ruta debe empezar por un disco, por ejemplo D:\\Peliculas'
			FolderNoDrive    = 'no hay ning\u00fan disco {0}'
			FolderNetwork    = '{0} es una unidad de red, que Docker Desktop no puede usar. Elija un disco de este equipo.'
			AskClient        = '\u00bfQu\u00e9 programa debe descargar?'
			AskServer        = '\u00bfQu\u00e9 programa debe reproducir su biblioteca en la TV y el m\u00f3vil?'
			Recommended      = 'recomendado'
			Torrents         = 'torrents'
			Usenet           = 'Usenet, requiere una suscripci\u00f3n de pago'
			None             = 'Ninguno, o ya tengo uno'
			JellyfinHelp     = 'gratis, se configura solo'
			PlexHelp         = 'requiere una cuenta de Plex'
			EmbyHelp         = 'algunas funciones son de pago'
			AskNumber        = 'Su elecci\u00f3n (1 a {0}, Intro para 1)'
			Summary          = 'Resumen'
			OneFolder        = 'Una sola carpeta para todo'
			SeparateFolders  = 'Carpetas separadas para pel\u00edculas, series, m\u00fasica y descargas'
			OneFolderHelp    = 'Una pel\u00edcula descargada ocupa su espacio una sola vez, incluso mientras se comparte (seed).'
			SeparateHelp     = 'Para carpetas en varios discos. Atenci\u00f3n: cada descarga se copia a la biblioteca. Tarda m\u00e1s y ocupa el doble mientras se conserve para compartirla (seed).'
			Movies           = 'Pel\u00edculas'
			Series           = 'Series'
			Music            = 'M\u00fasica'
			AskMusic         = 'M\u00fasica, si tiene'
			Downloads        = 'Carpeta de descargas'
			FolderTwice      = 'ya est\u00e1 elegida para otra cosa'
			SummaryFolder    = 'Pel\u00edculas y series'
			SummaryClient    = 'Descargas'
			SummaryServer    = 'Reproducci\u00f3n'
			SummaryInstall   = 'Ajustes'
			NoneShort        = 'ninguno'
			Cancelled        = 'No se ha instalado nada.'
			DockerMissing    = 'Cinephage funciona dentro de Docker Desktop, que no est\u00e1 instalado en este equipo.'
			DockerAsk        = '\u00bfInstalar Docker Desktop ahora? Acepta sus condiciones de uso (docker.com/legal), y es gratis para uso personal. (S/n)'
			DockerNoWinget   = 'Instale Docker Desktop desde https://www.docker.com/products/docker-desktop y vuelva a ejecutar este comando.'
			DockerInstalling = 'Instalando Docker Desktop. Windows puede pedirle permiso...'
			DockerFailed     = 'No se ha podido instalar Docker Desktop. Inst\u00e1lelo desde https://www.docker.com/products/docker-desktop y vuelva a ejecutar este comando.'
			DockerStarting   = 'Iniciando Docker Desktop. Puede tardar unos minutos...'
			DockerRestart    = 'Docker Desktop todav\u00eda no est\u00e1 listo. Reinicie el equipo, abra Docker Desktop, acepte sus condiciones si las muestra y vuelva a ejecutar este comando.'
			DockerLinux      = 'Docker Desktop est\u00e1 configurado para contenedores de Windows. Haga clic derecho en su icono junto al reloj, elija "Switch to Linux containers" y vuelva a ejecutar este comando.'
			OtherInstall     = 'Cinephage ya est\u00e1 instalado de otra forma en este equipo (un contenedor llamado "cinephage"). No se ha cambiado nada.'
			OldFound         = 'Una instalaci\u00f3n anterior de Cinephage dej\u00f3 sus cuentas y ajustes en este equipo.'
			OldKeep          = 'Recuperarlos'
			OldKeepHelp      = 'Vuelve a tener sus cuentas, contrase\u00f1as y ajustes.'
			OldErase         = 'Empezar de cero'
			OldEraseHelp     = 'Las cuentas y los ajustes se borran para siempre. Sus pel\u00edculas y series se conservan.'
			OldSure          = '\u00bfBorrar para siempre las cuentas y los ajustes? (s/N)'
			OldErasing       = 'Borrando los ajustes antiguos...'
			PortBusy         = 'El puerto {0} ya lo usa otro programa. Cierre ese programa o reinicie el equipo, y vuelva a ejecutar el mismo comando.'
			Updating         = 'Ajustes encontrados en {0}. Actualizando e iniciando...'
			ActionInstall    = 'Instalar e iniciar'
			ActionFiles      = 'Crear solo docker-compose.yaml y .env, sin iniciar nada'
			ActionFolder     = 'Guardar estos archivos y los ajustes en otra carpeta'
			ActionCancel     = 'Cancelar'
			FolderHasFiles   = 'ya contiene un archivo docker-compose.yaml o .env'
			FilesDone        = '\u00a1Los archivos est\u00e1n listos!'
			FilesStart       = 'Para iniciar, vuelva a ejecutar el mismo comando o estos:'
			Preparing        = 'Descargando Cinephage. La primera vez tarda unos minutos...'
			Downloading      = 'Descargando los programas...'
			Configuring      = 'Conectando los programas entre s\u00ed...'
			PlexClaim        = 'Para vincular Plex a su cuenta, abra https://www.plex.tv/claim, inicie sesi\u00f3n y copie el c\u00f3digo.'
			PlexAsk          = 'Pegue el c\u00f3digo aqu\u00ed en menos de 4 minutos (Intro para hacerlo m\u00e1s tarde)'
			Starting         = 'Iniciando...'
			Waiting          = 'Cinephage se est\u00e1 preparando...'
			StepFailed       = 'Este paso ha fallado. Las l\u00edneas de arriba explican por qu\u00e9. Puede volver a ejecutar este comando sin riesgo.'
			NotReady         = 'Cinephage tarda m\u00e1s de lo previsto. Espere un poco y abra {0}'
			Done             = '\u00a1Cinephage est\u00e1 listo!'
			DoneOpen         = 'Contin\u00fae en su navegador'
			DoneNetwork      = 'Desde otro dispositivo de la casa'
			DoneLogin        = 'Acceso a {0}'
			DoneUser         = 'Usuario'
			DonePassword     = 'Contrase\u00f1a'
			DoneSaved        = 'Estos datos tambi\u00e9n se guardan en {0}'
			DoneUpdate       = 'Para actualizar m\u00e1s adelante, vuelva a ejecutar el mismo comando.'
		}
		ru = @{
			Welcome          = '\u0423\u0441\u0442\u0430\u043d\u043e\u0432\u043a\u0430 Cinephage'
			WelcomeText      = '\u0422\u0440\u0438 \u0432\u043e\u043f\u0440\u043e\u0441\u0430, \u0438 \u0432\u0441\u0451 \u0443\u0441\u0442\u0430\u043d\u043e\u0432\u0438\u0442\u0441\u044f \u0441\u0430\u043c\u043e.'
			AskFolder        = '\u0413\u0434\u0435 \u0445\u0440\u0430\u043d\u0438\u0442\u044c \u0444\u0438\u043b\u044c\u043c\u044b \u0438 \u0441\u0435\u0440\u0438\u0430\u043b\u044b?'
			AskFolderHelp    = '\u041e\u0434\u043d\u0430 \u0433\u043b\u0430\u0432\u043d\u0430\u044f \u043f\u0430\u043f\u043a\u0430: \u0434\u043b\u044f \u0444\u0438\u043b\u044c\u043c\u043e\u0432, \u0441\u0435\u0440\u0438\u0430\u043b\u043e\u0432, \u043c\u0443\u0437\u044b\u043a\u0438 \u0438 \u0437\u0430\u0433\u0440\u0443\u0437\u043e\u043a \u0432 \u043d\u0435\u0439 \u0431\u0443\u0434\u0443\u0442 \u043e\u0442\u0434\u0435\u043b\u044c\u043d\u044b\u0435 \u043f\u0430\u043f\u043a\u0438. \u0415\u0441\u043b\u0438 \u0443 \u0432\u0430\u0441 \u0443\u0436\u0435 \u0435\u0441\u0442\u044c D:\\\u041c\u0435\u0434\u0438\u0430\\\u0424\u0438\u043b\u044c\u043c\u044b \u0438 D:\\\u041c\u0435\u0434\u0438\u0430\\\u0421\u0435\u0440\u0438\u0430\u043b\u044b, \u0432\u044b\u0431\u0435\u0440\u0438\u0442\u0435 D:\\\u041c\u0435\u0434\u0438\u0430.'
			FolderEnterKey   = 'Enter'
			FolderEnter      = '\u0438\u0441\u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u044c {0}'
			FolderChoose     = '\u0432\u044b\u0431\u0440\u0430\u0442\u044c \u0434\u0440\u0443\u0433\u0443\u044e \u043f\u0430\u043f\u043a\u0443'
			FolderType       = '\u0438\u043b\u0438 \u0432\u0432\u0435\u0434\u0438\u0442\u0435 \u043f\u0443\u0442\u044c'
			FolderAnswer     = '\u0412\u0430\u0448 \u0432\u044b\u0431\u043e\u0440'
			FolderInvalid    = '\u042d\u0442\u0443 \u043f\u0430\u043f\u043a\u0443 \u0438\u0441\u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u044c \u043d\u0435\u043b\u044c\u0437\u044f: {0}'
			FolderNeedsDrive = '\u043f\u0443\u0442\u044c \u0434\u043e\u043b\u0436\u0435\u043d \u043d\u0430\u0447\u0438\u043d\u0430\u0442\u044c\u0441\u044f \u0441 \u0434\u0438\u0441\u043a\u0430, \u043d\u0430\u043f\u0440\u0438\u043c\u0435\u0440 D:\\Movies'
			FolderNoDrive    = '\u0434\u0438\u0441\u043a\u0430 {0} \u043d\u0435\u0442'
			FolderNetwork    = '{0} \u2014 \u0441\u0435\u0442\u0435\u0432\u043e\u0439 \u0434\u0438\u0441\u043a, Docker Desktop \u043d\u0435 \u043c\u043e\u0436\u0435\u0442 \u0435\u0433\u043e \u0438\u0441\u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u044c. \u0412\u044b\u0431\u0435\u0440\u0438\u0442\u0435 \u0434\u0438\u0441\u043a \u044d\u0442\u043e\u0433\u043e \u043a\u043e\u043c\u043f\u044c\u044e\u0442\u0435\u0440\u0430.'
			AskClient        = '\u041a\u0430\u043a\u0430\u044f \u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c\u0430 \u0431\u0443\u0434\u0435\u0442 \u0437\u0430\u0433\u0440\u0443\u0436\u0430\u0442\u044c?'
			AskServer        = '\u041a\u0430\u043a\u0430\u044f \u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c\u0430 \u0431\u0443\u0434\u0435\u0442 \u043f\u043e\u043a\u0430\u0437\u044b\u0432\u0430\u0442\u044c \u0432\u0430\u0448\u0443 \u0431\u0438\u0431\u043b\u0438\u043e\u0442\u0435\u043a\u0443 \u043d\u0430 \u0422\u0412 \u0438 \u0442\u0435\u043b\u0435\u0444\u043e\u043d\u0435?'
			Recommended      = '\u0440\u0435\u043a\u043e\u043c\u0435\u043d\u0434\u0443\u0435\u043c'
			Torrents         = '\u0442\u043e\u0440\u0440\u0435\u043d\u0442\u044b'
			Usenet           = 'Usenet, \u043d\u0443\u0436\u043d\u0430 \u043f\u043b\u0430\u0442\u043d\u0430\u044f \u043f\u043e\u0434\u043f\u0438\u0441\u043a\u0430'
			None             = '\u041d\u0438\u043a\u0430\u043a\u0430\u044f, \u0438\u043b\u0438 \u0443\u0436\u0435 \u0435\u0441\u0442\u044c \u0441\u0432\u043e\u044f'
			JellyfinHelp     = '\u0431\u0435\u0441\u043f\u043b\u0430\u0442\u043d\u043e, \u043d\u0430\u0441\u0442\u0440\u043e\u0438\u0442\u0441\u044f \u0441\u0430\u043c\u0430'
			PlexHelp         = '\u043d\u0443\u0436\u043d\u0430 \u0443\u0447\u0451\u0442\u043d\u0430\u044f \u0437\u0430\u043f\u0438\u0441\u044c Plex'
			EmbyHelp         = '\u0447\u0430\u0441\u0442\u044c \u0444\u0443\u043d\u043a\u0446\u0438\u0439 \u043f\u043b\u0430\u0442\u043d\u0430\u044f'
			AskNumber        = '\u0412\u0430\u0448 \u0432\u044b\u0431\u043e\u0440 (\u043e\u0442 1 \u0434\u043e {0}, Enter \u2014 1)'
			Summary          = '\u0418\u0442\u043e\u0433'
			OneFolder        = '\u041e\u0434\u043d\u0430 \u043f\u0430\u043f\u043a\u0430 \u0434\u043b\u044f \u0432\u0441\u0435\u0433\u043e'
			SeparateFolders  = '\u041e\u0442\u0434\u0435\u043b\u044c\u043d\u044b\u0435 \u043f\u0430\u043f\u043a\u0438 \u0434\u043b\u044f \u0444\u0438\u043b\u044c\u043c\u043e\u0432, \u0441\u0435\u0440\u0438\u0430\u043b\u043e\u0432, \u043c\u0443\u0437\u044b\u043a\u0438 \u0438 \u0437\u0430\u0433\u0440\u0443\u0437\u043e\u043a'
			OneFolderHelp    = '\u0417\u0430\u0433\u0440\u0443\u0436\u0435\u043d\u043d\u044b\u0439 \u0444\u0438\u043b\u044c\u043c \u0437\u0430\u043d\u0438\u043c\u0430\u0435\u0442 \u043c\u0435\u0441\u0442\u043e \u0442\u043e\u043b\u044c\u043a\u043e \u043e\u0434\u0438\u043d \u0440\u0430\u0437, \u0434\u0430\u0436\u0435 \u043f\u043e\u043a\u0430 \u043e\u043d \u043d\u0430 \u0440\u0430\u0437\u0434\u0430\u0447\u0435.'
			SeparateHelp     = '\u0414\u043b\u044f \u043f\u0430\u043f\u043e\u043a \u043d\u0430 \u0440\u0430\u0437\u043d\u044b\u0445 \u0434\u0438\u0441\u043a\u0430\u0445. \u0412\u043d\u0438\u043c\u0430\u043d\u0438\u0435: \u043a\u0430\u0436\u0434\u0430\u044f \u0437\u0430\u0433\u0440\u0443\u0437\u043a\u0430 \u043a\u043e\u043f\u0438\u0440\u0443\u0435\u0442\u0441\u044f \u0432 \u0431\u0438\u0431\u043b\u0438\u043e\u0442\u0435\u043a\u0443. \u042d\u0442\u043e \u0434\u043e\u043b\u044c\u0448\u0435, \u0438 \u043e\u043d\u0430 \u0437\u0430\u043d\u0438\u043c\u0430\u0435\u0442 \u0432\u0434\u0432\u043e\u0435 \u0431\u043e\u043b\u044c\u0448\u0435 \u043c\u0435\u0441\u0442\u0430, \u043f\u043e\u043a\u0430 \u043e\u0441\u0442\u0430\u0451\u0442\u0441\u044f \u043d\u0430 \u0440\u0430\u0437\u0434\u0430\u0447\u0435.'
			Movies           = '\u0424\u0438\u043b\u044c\u043c\u044b'
			Series           = '\u0421\u0435\u0440\u0438\u0430\u043b\u044b'
			Music            = '\u041c\u0443\u0437\u044b\u043a\u0430'
			AskMusic         = '\u041c\u0443\u0437\u044b\u043a\u0430, \u0435\u0441\u043b\u0438 \u0435\u0441\u0442\u044c'
			Downloads        = '\u041f\u0430\u043f\u043a\u0430 \u0437\u0430\u0433\u0440\u0443\u0437\u043e\u043a'
			FolderTwice      = '\u043e\u043d\u0430 \u0443\u0436\u0435 \u0432\u044b\u0431\u0440\u0430\u043d\u0430 \u0434\u043b\u044f \u0434\u0440\u0443\u0433\u043e\u0433\u043e'
			SummaryFolder    = '\u0424\u0438\u043b\u044c\u043c\u044b \u0438 \u0441\u0435\u0440\u0438\u0430\u043b\u044b'
			SummaryClient    = '\u0417\u0430\u0433\u0440\u0443\u0437\u043a\u0438'
			SummaryServer    = '\u041f\u0440\u043e\u0441\u043c\u043e\u0442\u0440'
			SummaryInstall   = '\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438'
			NoneShort        = '\u043d\u0435\u0442'
			Cancelled        = '\u041d\u0438\u0447\u0435\u0433\u043e \u043d\u0435 \u0443\u0441\u0442\u0430\u043d\u043e\u0432\u043b\u0435\u043d\u043e.'
			DockerMissing    = 'Cinephage \u0440\u0430\u0431\u043e\u0442\u0430\u0435\u0442 \u0432 Docker Desktop, \u0430 \u043d\u0430 \u044d\u0442\u043e\u043c \u043a\u043e\u043c\u043f\u044c\u044e\u0442\u0435\u0440\u0435 \u043e\u043d \u043d\u0435 \u0443\u0441\u0442\u0430\u043d\u043e\u0432\u043b\u0435\u043d.'
			DockerAsk        = '\u0423\u0441\u0442\u0430\u043d\u043e\u0432\u0438\u0442\u044c Docker Desktop \u0441\u0435\u0439\u0447\u0430\u0441? \u0412\u044b \u043f\u0440\u0438\u043d\u0438\u043c\u0430\u0435\u0442\u0435 \u0435\u0433\u043e \u0443\u0441\u043b\u043e\u0432\u0438\u044f \u0438\u0441\u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u043d\u0438\u044f (docker.com/legal); \u0434\u043b\u044f \u043b\u0438\u0447\u043d\u043e\u0433\u043e \u0438\u0441\u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u043d\u0438\u044f \u043e\u043d \u0431\u0435\u0441\u043f\u043b\u0430\u0442\u0435\u043d. (\u0414/\u043d)'
			DockerNoWinget   = '\u0423\u0441\u0442\u0430\u043d\u043e\u0432\u0438\u0442\u0435 Docker Desktop \u0441 https://www.docker.com/products/docker-desktop \u0438 \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u0435 \u044d\u0442\u0443 \u043a\u043e\u043c\u0430\u043d\u0434\u0443 \u0441\u043d\u043e\u0432\u0430.'
			DockerInstalling = '\u0423\u0441\u0442\u0430\u043d\u043e\u0432\u043a\u0430 Docker Desktop. Windows \u043c\u043e\u0436\u0435\u0442 \u0437\u0430\u043f\u0440\u043e\u0441\u0438\u0442\u044c \u0440\u0430\u0437\u0440\u0435\u0448\u0435\u043d\u0438\u0435...'
			DockerFailed     = '\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u0443\u0441\u0442\u0430\u043d\u043e\u0432\u0438\u0442\u044c Docker Desktop. \u0423\u0441\u0442\u0430\u043d\u043e\u0432\u0438\u0442\u0435 \u0435\u0433\u043e \u0441 https://www.docker.com/products/docker-desktop \u0438 \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u0435 \u044d\u0442\u0443 \u043a\u043e\u043c\u0430\u043d\u0434\u0443 \u0441\u043d\u043e\u0432\u0430.'
			DockerStarting   = '\u0417\u0430\u043f\u0443\u0441\u043a Docker Desktop. \u042d\u0442\u043e \u043c\u043e\u0436\u0435\u0442 \u0437\u0430\u043d\u044f\u0442\u044c \u043d\u0435\u0441\u043a\u043e\u043b\u044c\u043a\u043e \u043c\u0438\u043d\u0443\u0442...'
			DockerRestart    = 'Docker Desktop \u0435\u0449\u0451 \u043d\u0435 \u0433\u043e\u0442\u043e\u0432. \u041f\u0435\u0440\u0435\u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u0435 \u043a\u043e\u043c\u043f\u044c\u044e\u0442\u0435\u0440, \u043e\u0442\u043a\u0440\u043e\u0439\u0442\u0435 Docker Desktop, \u043f\u0440\u0438\u043c\u0438\u0442\u0435 \u0443\u0441\u043b\u043e\u0432\u0438\u044f, \u0435\u0441\u043b\u0438 \u043e\u043d \u043f\u043e\u043f\u0440\u043e\u0441\u0438\u0442, \u0438 \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u0435 \u044d\u0442\u0443 \u043a\u043e\u043c\u0430\u043d\u0434\u0443 \u0441\u043d\u043e\u0432\u0430.'
			DockerLinux      = 'Docker Desktop \u043d\u0430\u0441\u0442\u0440\u043e\u0435\u043d \u043d\u0430 \u043a\u043e\u043d\u0442\u0435\u0439\u043d\u0435\u0440\u044b Windows. \u0429\u0451\u043b\u043a\u043d\u0438\u0442\u0435 \u043f\u0440\u0430\u0432\u043e\u0439 \u043a\u043d\u043e\u043f\u043a\u043e\u0439 \u043f\u043e \u0435\u0433\u043e \u0437\u043d\u0430\u0447\u043a\u0443 \u0432\u043e\u0437\u043b\u0435 \u0447\u0430\u0441\u043e\u0432, \u0432\u044b\u0431\u0435\u0440\u0438\u0442\u0435 "Switch to Linux containers" \u0438 \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u0435 \u044d\u0442\u0443 \u043a\u043e\u043c\u0430\u043d\u0434\u0443 \u0441\u043d\u043e\u0432\u0430.'
			OtherInstall     = 'Cinephage \u0443\u0436\u0435 \u0443\u0441\u0442\u0430\u043d\u043e\u0432\u043b\u0435\u043d \u043d\u0430 \u044d\u0442\u043e\u043c \u043a\u043e\u043c\u043f\u044c\u044e\u0442\u0435\u0440\u0435 \u0434\u0440\u0443\u0433\u0438\u043c \u0441\u043f\u043e\u0441\u043e\u0431\u043e\u043c (\u043a\u043e\u043d\u0442\u0435\u0439\u043d\u0435\u0440 "cinephage"). \u041d\u0438\u0447\u0435\u0433\u043e \u043d\u0435 \u0438\u0437\u043c\u0435\u043d\u0435\u043d\u043e.'
			OldFound         = '\u041f\u0440\u0435\u0436\u043d\u044f\u044f \u0443\u0441\u0442\u0430\u043d\u043e\u0432\u043a\u0430 Cinephage \u043e\u0441\u0442\u0430\u0432\u0438\u043b\u0430 \u043d\u0430 \u044d\u0442\u043e\u043c \u043a\u043e\u043c\u043f\u044c\u044e\u0442\u0435\u0440\u0435 \u0441\u0432\u043e\u0438 \u0443\u0447\u0451\u0442\u043d\u044b\u0435 \u0437\u0430\u043f\u0438\u0441\u0438 \u0438 \u043d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438.'
			OldKeep          = '\u0418\u0441\u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u044c \u0438\u0445'
			OldKeepHelp      = '\u0412\u0430\u0448\u0438 \u0443\u0447\u0451\u0442\u043d\u044b\u0435 \u0437\u0430\u043f\u0438\u0441\u0438, \u043f\u0430\u0440\u043e\u043b\u0438 \u0438 \u043d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438 \u0432\u0435\u0440\u043d\u0443\u0442\u0441\u044f.'
			OldErase         = '\u041d\u0430\u0447\u0430\u0442\u044c \u0441 \u043d\u0443\u043b\u044f'
			OldEraseHelp     = '\u0423\u0447\u0451\u0442\u043d\u044b\u0435 \u0437\u0430\u043f\u0438\u0441\u0438 \u0438 \u043d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438 \u0431\u0443\u0434\u0443\u0442 \u0443\u0434\u0430\u043b\u0435\u043d\u044b \u043d\u0430\u0432\u0441\u0435\u0433\u0434\u0430. \u0424\u0438\u043b\u044c\u043c\u044b \u0438 \u0441\u0435\u0440\u0438\u0430\u043b\u044b \u043e\u0441\u0442\u0430\u043d\u0443\u0442\u0441\u044f.'
			OldSure          = '\u0423\u0434\u0430\u043b\u0438\u0442\u044c \u0443\u0447\u0451\u0442\u043d\u044b\u0435 \u0437\u0430\u043f\u0438\u0441\u0438 \u0438 \u043d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438 \u043d\u0430\u0432\u0441\u0435\u0433\u0434\u0430? (\u0434/\u041d)'
			OldErasing       = '\u0423\u0434\u0430\u043b\u0435\u043d\u0438\u0435 \u0441\u0442\u0430\u0440\u044b\u0445 \u043d\u0430\u0441\u0442\u0440\u043e\u0435\u043a...'
			PortBusy         = '\u041f\u043e\u0440\u0442 {0} \u0443\u0436\u0435 \u0437\u0430\u043d\u044f\u0442 \u0434\u0440\u0443\u0433\u043e\u0439 \u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c\u043e\u0439. \u0417\u0430\u043a\u0440\u043e\u0439\u0442\u0435 \u0435\u0451 \u0438\u043b\u0438 \u043f\u0435\u0440\u0435\u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u0435 \u043a\u043e\u043c\u043f\u044c\u044e\u0442\u0435\u0440, \u0437\u0430\u0442\u0435\u043c \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u0435 \u0442\u0443 \u0436\u0435 \u043a\u043e\u043c\u0430\u043d\u0434\u0443 \u0441\u043d\u043e\u0432\u0430.'
			Updating         = '\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438 \u043d\u0430\u0439\u0434\u0435\u043d\u044b \u0432 {0}. \u041e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u0435 \u0438 \u0437\u0430\u043f\u0443\u0441\u043a...'
			ActionInstall    = '\u0423\u0441\u0442\u0430\u043d\u043e\u0432\u0438\u0442\u044c \u0438 \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u044c'
			ActionFiles      = '\u0422\u043e\u043b\u044c\u043a\u043e \u0441\u043e\u0437\u0434\u0430\u0442\u044c docker-compose.yaml \u0438 .env, \u043d\u0438\u0447\u0435\u0433\u043e \u043d\u0435 \u0437\u0430\u043f\u0443\u0441\u043a\u0430\u044f'
			ActionFolder     = '\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c \u044d\u0442\u0438 \u0444\u0430\u0439\u043b\u044b \u0438 \u043d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0438 \u0432 \u0434\u0440\u0443\u0433\u043e\u0439 \u043f\u0430\u043f\u043a\u0435'
			ActionCancel     = '\u041e\u0442\u043c\u0435\u043d\u0430'
			FolderHasFiles   = '\u0432 \u043d\u0435\u0439 \u0443\u0436\u0435 \u0435\u0441\u0442\u044c \u0444\u0430\u0439\u043b docker-compose.yaml \u0438\u043b\u0438 .env'
			FilesDone        = '\u0424\u0430\u0439\u043b\u044b \u0433\u043e\u0442\u043e\u0432\u044b!'
			FilesStart       = '\u0427\u0442\u043e\u0431\u044b \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u044c, \u0432\u044b\u043f\u043e\u043b\u043d\u0438\u0442\u0435 \u0442\u0443 \u0436\u0435 \u043a\u043e\u043c\u0430\u043d\u0434\u0443 \u0441\u043d\u043e\u0432\u0430 \u0438\u043b\u0438 \u044d\u0442\u0438:'
			Preparing        = '\u0417\u0430\u0433\u0440\u0443\u0437\u043a\u0430 Cinephage. \u0412 \u043f\u0435\u0440\u0432\u044b\u0439 \u0440\u0430\u0437 \u044d\u0442\u043e \u0437\u0430\u0439\u043c\u0451\u0442 \u043d\u0435\u0441\u043a\u043e\u043b\u044c\u043a\u043e \u043c\u0438\u043d\u0443\u0442...'
			Downloading      = '\u0417\u0430\u0433\u0440\u0443\u0437\u043a\u0430 \u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c...'
			Configuring      = '\u041d\u0430\u0441\u0442\u0440\u043e\u0439\u043a\u0430 \u0441\u0432\u044f\u0437\u0438 \u043c\u0435\u0436\u0434\u0443 \u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c\u0430\u043c\u0438...'
			PlexClaim        = '\u0427\u0442\u043e\u0431\u044b \u0441\u0432\u044f\u0437\u0430\u0442\u044c Plex \u0441 \u0432\u0430\u0448\u0435\u0439 \u0443\u0447\u0451\u0442\u043d\u043e\u0439 \u0437\u0430\u043f\u0438\u0441\u044c\u044e, \u043e\u0442\u043a\u0440\u043e\u0439\u0442\u0435 https://www.plex.tv/claim, \u0432\u043e\u0439\u0434\u0438\u0442\u0435 \u0438 \u0441\u043a\u043e\u043f\u0438\u0440\u0443\u0439\u0442\u0435 \u043a\u043e\u0434.'
			PlexAsk          = '\u0412\u0441\u0442\u0430\u0432\u044c\u0442\u0435 \u043a\u043e\u0434 \u0441\u044e\u0434\u0430 \u0432 \u0442\u0435\u0447\u0435\u043d\u0438\u0435 4 \u043c\u0438\u043d\u0443\u0442 (Enter \u2014 \u0441\u0434\u0435\u043b\u0430\u0442\u044c \u043f\u043e\u0437\u0436\u0435)'
			Starting         = '\u0417\u0430\u043f\u0443\u0441\u043a...'
			Waiting          = 'Cinephage \u0433\u043e\u0442\u043e\u0432\u0438\u0442\u0441\u044f...'
			StepFailed       = '\u042d\u0442\u043e\u0442 \u0448\u0430\u0433 \u043d\u0435 \u0443\u0434\u0430\u043b\u0441\u044f. \u041f\u0440\u0438\u0447\u0438\u043d\u0430 \u0443\u043a\u0430\u0437\u0430\u043d\u0430 \u0432 \u0441\u0442\u0440\u043e\u043a\u0430\u0445 \u0432\u044b\u0448\u0435. \u041a\u043e\u043c\u0430\u043d\u0434\u0443 \u043c\u043e\u0436\u043d\u043e \u0441\u043f\u043e\u043a\u043e\u0439\u043d\u043e \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u044c \u0441\u043d\u043e\u0432\u0430.'
			NotReady         = 'Cinephage \u0437\u0430\u043f\u0443\u0441\u043a\u0430\u0435\u0442\u0441\u044f \u0434\u043e\u043b\u044c\u0448\u0435 \u043e\u0431\u044b\u0447\u043d\u043e\u0433\u043e. \u041f\u043e\u0434\u043e\u0436\u0434\u0438\u0442\u0435 \u043d\u0435\u043c\u043d\u043e\u0433\u043e \u0438 \u043e\u0442\u043a\u0440\u043e\u0439\u0442\u0435 {0}'
			Done             = 'Cinephage \u0433\u043e\u0442\u043e\u0432!'
			DoneOpen         = '\u041f\u0440\u043e\u0434\u043e\u043b\u0436\u0438\u0442\u0435 \u0432 \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0435'
			DoneNetwork      = '\u0421 \u0434\u0440\u0443\u0433\u043e\u0433\u043e \u0443\u0441\u0442\u0440\u043e\u0439\u0441\u0442\u0432\u0430 \u0434\u043e\u043c\u0430'
			DoneLogin        = '\u0412\u0445\u043e\u0434 \u0432 {0}'
			DoneUser         = '\u0418\u043c\u044f \u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u0435\u043b\u044f'
			DonePassword     = '\u041f\u0430\u0440\u043e\u043b\u044c'
			DoneSaved        = '\u042d\u0442\u0438 \u0434\u0430\u043d\u043d\u044b\u0435 \u0442\u0430\u043a\u0436\u0435 \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u044b \u0432 {0}'
			DoneUpdate       = '\u0427\u0442\u043e\u0431\u044b \u043e\u0431\u043d\u043e\u0432\u0438\u0442\u044c \u043f\u043e\u0437\u0436\u0435, \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u0435 \u0442\u0443 \u0436\u0435 \u043a\u043e\u043c\u0430\u043d\u0434\u0443 \u0441\u043d\u043e\u0432\u0430.'
		}
	}
	$language = if ($env:CINEPHAGE_LANG) { $env:CINEPHAGE_LANG } else { (Get-UICulture).TwoLetterISOLanguageName }
	if (-not $messages.ContainsKey($language)) { $language = 'en' }

	function Get-Text([string]$Key) {
		[regex]::Unescape($messages[$language][$Key]) -f $args
	}
	function Stop-Install([string]$Text) { throw [OperationCanceledException]::new($Text) }

	# ---- Looks ----------------------------------------------------------------

	# Colours and movement are only for a person who looks at a window that has them.
	$isLive = [bool]$Host.UI.SupportsVirtualTerminal -and -not [Console]::IsOutputRedirected
	$colors = @{ Accent = '38;5;44'; Strong = '1'; Soft = '38;5;245'; Good = '38;5;78'; Warn = '38;5;215'; Link = '1;4;38;5;44' }
	$escape = [string][char]27
	# Only signs that the fonts of the old Windows console have too.
	$dot, $ring, $edge, $top, $bottom, $tick, $arrow, $square, $block =
		[string[]][char[]](0x25CF, 0x25CB, 0x2502, 0x250C, 0x2514, 0x221A, 0x25BA, 0x25A0, 0x2588)

	function Add-Color([string]$Color, [string]$Text) {
		if (-not $isLive -or $env:NO_COLOR) { return $Text }
		$code = if ($colors.ContainsKey($Color)) { $colors[$Color] } else { $Color }
		"$escape[${code}m$Text$escape[0m"
	}

	function Get-WindowWidth {
		$width = try { [Console]::WindowWidth } catch { 0 }
		if ($width -lt 20) { return 80 }
		[Math]::Min($width, 100)
	}

	function Write-Banner {
		$rows = @(
			' ###### ## ###   ## ####### ######  ##   ##  #####   ######  #######'
			'##      ## ####  ## ##      ##   ## ##   ## ##   ## ##       ##     '
			'##      ## ## ## ## #####   ######  ####### ####### ##   ### #####  '
			'##      ## ##  #### ##      ##      ##   ## ##   ## ##    ## ##     '
			' ###### ## ##   ### ####### ##      ##   ## ##   ##  ######  #######'
		)
		$rowColors = 45, 44, 43, 79, 115
		Write-Host ''
		if ((Get-WindowWidth) -ge 74) {
			$film = Add-Color Soft ("$square " * 34)
			Write-Host "  $film"
			for ($i = 0; $i -lt $rows.Count; $i++) {
				Write-Host "  $(Add-Color "38;5;$($rowColors[$i])" $rows[$i].Replace('#', $block))"
			}
			Write-Host "  $film"
			Write-Host ''
		}
		Write-Host "  $(Add-Color Strong (Get-Text Welcome))"
	}

	# Under the title of a question, without cutting words.
	function Write-Wrapped([string]$Text, [string]$Color = 'Soft', [string]$Indent = (' ' * 9)) {
		$room = (Get-WindowWidth) - $Indent.Length - 2
		$line = ''
		foreach ($word in $Text -split ' ') {
			if ($line -and $line.Length + 1 + $word.Length -gt $room) {
				Write-Host "$Indent$(Add-Color $Color $line)"
				$line = ''
			}
			$line = "$line $word".TrimStart()
		}
		Write-Host "$Indent$(Add-Color $Color $line)"
	}

	function Write-Question([int]$Number, [string]$Title) {
		$dots = (1..3 | ForEach-Object { if ($_ -le $Number) { $dot } else { $ring } }) -join ' '
		Write-Host ''
		Write-Host "  $(Add-Color Accent $dots)  $(Add-Color Strong $Title)"
	}

	# Aligned "label, value" lines with a coloured edge.
	function Write-Rows([string]$Color, $Rows) {
		$width = ($Rows.Keys | Measure-Object Length -Maximum).Maximum
		foreach ($label in $Rows.Keys) {
			Write-Host "  $(Add-Color $Color $edge)  $(Add-Color Soft $label.PadRight($width))  $($Rows[$label])"
		}
	}

	function Write-Step([string]$Text) {
		Write-Host ''
		Write-Host "  $(Add-Color Accent $arrow) $Text"
	}

	# Shows a small animation until the check answers true.
	function Wait-Until([string]$Label, [scriptblock]$Check) {
		$frame = 0
		while (-not (& $Check)) {
			if ($isLive) {
				Write-Host "`r  $(Add-Color Accent ('\|/-'[$frame % 4])) $Label" -NoNewline
				$frame++
			}
			Start-Sleep -Milliseconds 200
		}
		if ($isLive) { Write-Host "`r$escape[K" -NoNewline }
	}
	function Write-Finished([string]$Label) {
		Write-Host "  $(Add-Color Good $tick) $($Label -replace '\. .*$|\.+$')"
	}

	# ---- Commands -------------------------------------------------------------

	# Docker writes its progress on the error stream, which must not count as a failure.
	function Invoke-Docker {
		$ErrorActionPreference = 'Continue'
		& $script:docker @args
	}

	# What Docker writes only shows when it fails.
	function Invoke-DockerQuietly([string]$Label, [string[]]$Arguments) {
		$logs = [IO.Path]::GetTempFileName(), [IO.Path]::GetTempFileName()
		try {
			# A backslash before the closing quote would escape it.
			$line = ($Arguments | ForEach-Object { '"' + ($_ -replace '(\\+)$', '$1$1') + '"' }) -join ' '
			$process = Start-Process $script:docker $line -NoNewWindow -PassThru `
				-RedirectStandardOutput $logs[0] -RedirectStandardError $logs[1]
			# Without this, Windows PowerShell 5.1 forgets the exit code.
			[void]$process.Handle
			Wait-Until $Label { $process.HasExited }
			$process.WaitForExit()
			if ($process.ExitCode -ne 0) {
				Write-Host "  $Label"
				$lines = @(Get-Content -LiteralPath $logs -Encoding UTF8)
				$lines | Select-Object -Last 15 | ForEach-Object { Write-Host $_ }
				if ("$lines" -match 'ports? [^|]*?0\.0\.0\.0:(\d+)|0\.0\.0\.0:(\d+) failed: port') {
					Stop-Install (Get-Text PortBusy "$($Matches[1])$($Matches[2])")
				}
				Stop-Install (Get-Text StepFailed)
			}
			Write-Finished $Label
		} finally {
			Remove-Item -LiteralPath $logs -Force -ErrorAction SilentlyContinue
		}
	}

	function Test-Yes([string]$Question) {
		if ($env:CINEPHAGE_YES -eq '1') { return $true }
		# Yes in each language.
		(Read-Host "  $Question").Trim() -match '^([yojs\u0434].*)?$'
	}

	# ---- Docker ---------------------------------------------------------------

	function Find-Docker {
		$found = Get-Command docker -CommandType Application -ErrorAction SilentlyContinue |
			Select-Object -First 1
		if ($found) { return $found.Source }
		# Just installed: this window does not know the new PATH yet.
		$path = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'
		if (Test-Path $path) { return $path }
	}

	function Test-DockerReady {
		$ErrorActionPreference = 'Continue'
		$system = & $script:docker info --format '{{.OSType}}' 2>$null
		if ($LASTEXITCODE -ne 0 -or -not $system) { return $false }
		if ("$system".Trim() -eq 'windows') { Stop-Install (Get-Text DockerLinux) }
		$true
	}

	function Install-Docker {
		Write-Host ''
		Write-Host "  $(Get-Text DockerMissing)"
		if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
			Stop-Install (Get-Text DockerNoWinget)
		}
		if (-not (Test-Yes (Get-Text DockerAsk))) { Stop-Install (Get-Text Cancelled) }
		Write-Step (Get-Text DockerInstalling)
		winget install --id Docker.DockerDesktop --exact --source winget --accept-source-agreements --accept-package-agreements | Out-Host
		$script:docker = Find-Docker
		if (-not $script:docker) { Stop-Install (Get-Text DockerFailed) }
	}

	function Start-Docker {
		if (Test-DockerReady) { return }
		Write-Host ''
		$desktop = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
		if (Test-Path $desktop) { Start-Process $desktop }
		$deadline = (Get-Date).AddMinutes(5)
		Wait-Until (Get-Text DockerStarting) { (Test-DockerReady) -or (Get-Date) -gt $deadline }
		if (-not (Test-DockerReady)) { Stop-Install (Get-Text DockerRestart) }
		Write-Finished (Get-Text DockerStarting)
	}

	# ---- Questions ------------------------------------------------------------

	function Get-DefaultFolder {
		$drive = [IO.DriveInfo]::GetDrives() |
			Where-Object { $_.IsReady -and $_.DriveType -eq 'Fixed' } |
			Sort-Object AvailableFreeSpace -Descending | Select-Object -First 1
		# The root of the Windows drive is not a place for the user's files.
		if (-not $drive -or $drive.Name.TrimEnd([char]92) -eq $env:SystemDrive) {
			return Join-Path $HOME 'Cinephage\Media'
		}
		Join-Path $drive.Name 'Cinephage'
	}

	function Select-Folder([string]$Start) {
		Add-Type -AssemblyName System.Windows.Forms
		$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
		$dialog.Description = Get-Text AskFolder
		if (Test-Path -LiteralPath $Start) { $dialog.SelectedPath = $Start }
		# Without an owner in front, the dialog can open behind this window.
		$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
		try {
			if ($dialog.ShowDialog($owner) -eq 'OK') { return $dialog.SelectedPath }
		} finally {
			$owner.Dispose()
			$dialog.Dispose()
		}
	}

	# Returns why a folder cannot be used, or nothing. It creates nothing yet.
	function Get-FolderProblem([string]$Path) {
		if ($Path -notmatch '^[A-Za-z]:[\\/]') { return Get-Text FolderNeedsDrive }
		$drive = [IO.DriveInfo]$Path.Substring(0, 2)
		if ($drive.DriveType -eq 'Network') { return Get-Text FolderNetwork $Path.Substring(0, 2) }
		if (-not $drive.IsReady) { return Get-Text FolderNoDrive $Path.Substring(0, 2) }
	}

	function Initialize-MediaFolder($Media) {
		try {
			[void][IO.Directory]::CreateDirectory([IO.Path]::Combine($Media.Main, 'downloads'))
			foreach ($path in $Media.Separate.Values) { [void][IO.Directory]::CreateDirectory($path) }
		} catch {
			Stop-Install (Get-Text FolderInvalid $_.Exception.GetBaseException().Message)
		}
	}

	# The folder of docker-compose.yaml and .env: those of something else are not replaced.
	function Get-InstallFolderProblem([string]$Path) {
		$problem = Get-FolderProblem $Path
		if ($problem) { return $problem }
		foreach ($file in 'docker-compose.yaml', '.env') {
			if ([IO.File]::Exists([IO.Path]::Combine($Path, $file))) { return Get-Text FolderHasFiles }
		}
	}

	function Read-Folder([string]$Default, [string]$Check) {
		$enter = "[$(Get-Text FolderEnterKey)]"
		while ($true) {
			Write-Host ''
			Write-Host "         $(Add-Color Accent $enter)  $(Get-Text FolderEnter (Add-Color Strong $Default))"
			Write-Host "         $(Add-Color Accent '[C]'.PadRight($enter.Length))  $(Get-Text FolderChoose)"
			Write-Host "         $(' ' * $enter.Length)  $(Get-Text FolderType)"
			Write-Host ''
			$answer = (Read-Host "         $(Get-Text FolderAnswer)").Trim().Trim('"')
			$folder = if (-not $answer) { $Default }
				elseif ($answer -eq 'c') { Select-Folder $Default }
				else { $answer }
			if (-not $folder) { continue }
			$problem = & $Check $folder
			if (-not $problem) {
				Write-Host "         $(Add-Color Good "$tick $folder")"
				return $folder
			}
			Write-Wrapped (Get-Text FolderInvalid $problem) Warn
		}
	}

	# The main folder, and those kept out of it: name inside the stack = path.
	function Read-MediaFolder {
		$given = [ordered]@{ movies = $env:CINEPHAGE_MOVIES; tv = $env:CINEPHAGE_TV; music = $env:CINEPHAGE_MUSIC; downloads = $env:CINEPHAGE_DOWNLOADS }
		$isSeparate = [bool]($given.Values | Where-Object { $_ })
		$main = $env:CINEPHAGE_MEDIA
		if ($main) {
			$problem = Get-FolderProblem $main
			if ($problem) { Stop-Install (Get-Text FolderInvalid $problem) }
			if (-not $isSeparate) { return @{ Main = $main; Separate = [ordered]@{} } }
		}
		if (-not $isSeparate) {
			$ways = [ordered]@{ one = @((Get-Text OneFolder), '', (Get-Text OneFolderHelp)); separate = @((Get-Text SeparateFolders), '', (Get-Text SeparateHelp)) }
			$isSeparate = (Read-Choice 1 (Get-Text AskFolder) $ways '') -eq 'separate'
			Write-Host ''
		}
		if (-not $isSeparate) {
			Write-Wrapped (Get-Text AskFolderHelp)
			return @{ Main = Read-Folder (Get-DefaultFolder) Get-FolderProblem; Separate = [ordered]@{} }
		}

		# Still there for what has no folder of its own, such as anime.
		if (-not $main) { $main = Get-DefaultFolder }
		# Not everyone has music: the question must not look like a duty.
		$labels = @{ movies = 'Movies'; tv = 'Series'; music = 'AskMusic'; downloads = 'Downloads' }
		$script:chosenFolders = @()
		$separate = [ordered]@{}
		foreach ($name in @($given.Keys)) {
			$inside = [IO.Path]::Combine($main, $name)
			$path = $given[$name]
			if (-not $path -and $env:CINEPHAGE_YES -eq '1') { $path = $inside }
			if ($path) {
				$problem = Get-SeparateFolderProblem $path
				if ($problem) { Stop-Install (Get-Text FolderInvalid "${path}: $problem") }
			} else {
				Write-Host ''
				Write-Host "         $(Add-Color Strong (Get-Text $labels[$name]))"
				$path = Read-Folder $inside Get-SeparateFolderProblem
			}
			$script:chosenFolders += Get-PlainPath $path
			if ((Get-PlainPath $path) -ne (Get-PlainPath $inside)) { $separate[$name] = $path }
		}
		@{ Main = $main; Separate = $separate }
	}

	function Get-PlainPath([string]$Path) { $Path.Replace('/', '\').TrimEnd([char]92) }

	# Two names for one folder would show each movie as a download, or as a series.
	function Get-SeparateFolderProblem([string]$Path) {
		if ($script:chosenFolders -contains (Get-PlainPath $Path)) { return Get-Text FolderTwice }
		Get-FolderProblem $Path
	}

	# $Choices: ordered id = @(name, description). The first one is the recommended one.
	# Without a number there is no title.
	function Read-Choice([int]$Number, [string]$Title, $Choices, [string]$Given) {
		$ids = @($Choices.Keys)
		if ($Given) {
			if ($ids -notcontains $Given) { Stop-Install "$Given ? ($($ids -join ', '))" }
			return $Given
		}
		if ($Number) {
			Write-Question $Number $Title
			Write-Host ''
		}
		for ($i = 0; $i -lt $ids.Count; $i++) {
			$name, $description, $note = $Choices[$ids[$i]]
			if ($description) { $name = "$(Add-Color Strong $name.PadRight(13)) $(Add-Color Soft $description)" }
			if ($i -eq 0) { $name = "$name  $(Add-Color Good "$dot $(Get-Text Recommended)")" }
			Write-Host "         $(Add-Color Accent ($i + 1))  $name"
			if ($note) { Write-Wrapped $note Soft (' ' * 12) }
		}
		Write-Host ''
		while ($true) {
			$answer = (Read-Host "         $(Get-Text AskNumber $ids.Count)").Trim()
			if (-not $answer) { return $ids[0] }
			$number = 0
			if ([int]::TryParse($answer, [ref]$number) -and $number -ge 1 -and $number -le $ids.Count) {
				return $ids[$number - 1]
			}
		}
	}

	# ---- What the computer already knows --------------------------------------

	function Get-TimeZoneName {
		try {
			$name = ''
			if ([TimeZoneInfo]::TryConvertWindowsIdToIanaId([TimeZoneInfo]::Local.Id, [ref]$name)) {
				return $name
			}
		} catch {
			# Windows PowerShell 5.1 has no such method, but can ask Windows itself.
		}
		try {
			[void][Windows.Globalization.Calendar, Windows.Globalization, ContentType = WindowsRuntime]
			return (New-Object Windows.Globalization.Calendar).GetTimeZone()
		} catch {
			return 'UTC'
		}
	}

	# Ports in use, and the ranges Windows keeps for itself, as "80,443,50000-50059".
	function Get-BusyPorts {
		$network = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
		$ports = @($network.GetActiveTcpListeners() + $network.GetActiveUdpListeners() |
				ForEach-Object Port | Sort-Object -Unique)
		$ranges = @('tcp', 'udp' |
				ForEach-Object { netsh interface ipv4 show excludedportrange protocol=$_ } |
				Select-String '^\s*(\d+)\s+(\d+)' |
				ForEach-Object { "$($_.Matches[0].Groups[1].Value)-$($_.Matches[0].Groups[2].Value)" })
		($ports + $ranges) -join ','
	}

	function Get-NetworkAddress {
		try {
			(Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } |
				Select-Object -First 1).IPv4Address.IPAddress | Select-Object -First 1
		} catch {
			$null
		}
	}

	function Read-Settings([string]$Path) {
		$settings = @{}
		foreach ($line in [IO.File]::ReadAllLines($Path)) {
			if ($line -match '^(\w+)=(.*)$') { $settings[$Matches[1]] = $Matches[2] }
		}
		$settings
	}

	# ---- Install --------------------------------------------------------------

	function Write-Files([string]$Folder) {
		$side = Add-Color Good $edge
		Write-Host ''
		Write-Host "  $(Add-Color Good "$top  $tick $(Get-Text FilesDone)")"
		Write-Host "  $side"
		Write-Rows Good ([ordered]@{
				'docker-compose.yaml' = Join-Path $Folder 'docker-compose.yaml'
				'.env'                = Join-Path $Folder '.env'
			})
		Write-Host "  $side"
		Write-Host "  $side  $(Get-Text FilesStart)"
		foreach ($line in "cd ""$Folder""", 'docker compose run --rm setup', 'docker compose up --detach') {
			Write-Host "  $side  $(Add-Color Accent $line)"
		}
		Write-Host "  $(Add-Color Good $bottom)"
		Write-Host ''
	}

	# When the install folder is gone but not the settings, a new install would show a
	# password the programs do not know. Returns whether the earlier install is back.
	function Restore-OldInstall([string]$Folder, [string]$Image) {
		$script:docker = Find-Docker
		if (-not $script:docker) { return $false }
		Start-Docker
		$volumes = @('cinephage', 'qbittorrent', 'transmission', 'deluge', 'sabnzbd', 'nzbget', 'jellyfin', 'plex', 'emby' |
				ForEach-Object { Invoke-Docker volume ls --quiet --filter "name=^cinephage_$_-config$" })
		if ($volumes -notcontains 'cinephage_cinephage-config') { return $false }
		Write-Host ''
		Write-Wrapped (Get-Text OldFound) Warn
		Write-Host ''
		$actions = [ordered]@{
			keep   = @((Get-Text OldKeep), '', (Get-Text OldKeepHelp))
			erase  = @((Get-Text OldErase), '', (Get-Text OldEraseHelp))
			cancel = @((Get-Text ActionCancel), '')
		}
		$action = 'keep'
		while ($env:CINEPHAGE_YES -ne '1') {
			$action = Read-Choice 0 '' $actions ''
			Write-Host ''
			if ($action -ne 'erase') { break }
			if ((Read-Host "         $(Get-Text OldSure)").Trim() -match '^[yojs\u0434]') { break }
			Write-Host ''
		}
		if ($action -eq 'cancel') { Stop-Install (Get-Text Cancelled) }
		if ($action -eq 'erase') {
			$containers = @($volumes | ForEach-Object { Invoke-Docker ps --all --quiet --filter "volume=$_" } | Sort-Object -Unique)
			if ($containers) { Invoke-Docker rm --force @containers | Out-Null }
			Invoke-DockerQuietly (Get-Text OldErasing) (@('volume', 'rm') + $volumes)
			return $false
		}
		[void][IO.Directory]::CreateDirectory($Folder)
		Invoke-DockerQuietly (Get-Text Preparing) @(
			'run', '--rm', '--entrypoint', 'node', '--volume', 'cinephage_cinephage-config:/old:ro'
			'--volume', "${Folder}:/out", $Image, 'scripts/install-stack.js', 'restore'
		)
		$true
	}

	function Install-Cinephage {
		$usualFolder = if ($env:CINEPHAGE_DIR) { $env:CINEPHAGE_DIR } else { Join-Path $HOME 'Cinephage' }
		$folder = $usualFolder
		# A folder that is not the usual one is noted here, for the next time.
		$note = Join-Path $HOME '.cinephage-folder'
		if (-not $env:CINEPHAGE_DIR -and [IO.File]::Exists($note)) {
			$picked = [IO.File]::ReadAllText($note).Trim()
			if ($picked -and [IO.File]::Exists([IO.Path]::Combine($picked, 'docker-compose.yaml'))) { $folder = $picked }
		}
		$image = if ($env:CINEPHAGE_IMAGE) { $env:CINEPHAGE_IMAGE } else { 'ghcr.io/cinephage/cinephage:latest' }
		$composeFile = Join-Path $folder 'docker-compose.yaml'
		$isNew = -not ([IO.File]::Exists($composeFile) -and [IO.File]::Exists((Join-Path $folder '.env')))

		Write-Banner
		# Someone's own compose file is not ours to start or to replace.
		if ([IO.File]::Exists($composeFile) -and [IO.File]::ReadAllText($composeFile) -notmatch '(?m)^  setup:') {
			Stop-Install (Get-Text OtherInstall)
		}
		if ($isNew) { $isNew = -not (Restore-OldInstall $folder $image) }
		if ($isNew) { Write-Host "  $(Add-Color Soft (Get-Text WelcomeText))" }

		if ($isNew) {
			$clients = [ordered]@{
				qbittorrent  = @('qBittorrent', (Get-Text Torrents))
				transmission = @('Transmission', (Get-Text Torrents))
				deluge       = @('Deluge', (Get-Text Torrents))
				sabnzbd      = @('SABnzbd', (Get-Text Usenet))
				nzbget       = @('NZBGet', (Get-Text Usenet))
				none         = @((Get-Text None), '')
			}
			$servers = [ordered]@{
				jellyfin = @('Jellyfin', (Get-Text JellyfinHelp))
				plex     = @('Plex', (Get-Text PlexHelp))
				emby     = @('Emby', (Get-Text EmbyHelp))
				none     = @((Get-Text None), '')
			}
			$media = Read-MediaFolder
			$client = Read-Choice 2 (Get-Text AskClient) $clients $env:CINEPHAGE_CLIENT
			$server = Read-Choice 3 (Get-Text AskServer) $servers $env:CINEPHAGE_SERVER

			$actions = [ordered]@{
				install = @((Get-Text ActionInstall), '')
				files   = @((Get-Text ActionFiles), '')
				folder  = @((Get-Text ActionFolder), '')
				cancel  = @((Get-Text ActionCancel), '')
			}
			while ($true) {
				Write-Host ''
				Write-Host "  $(Add-Color Accent $top)  $(Add-Color Strong (Get-Text Summary))"
				$rows = [ordered]@{}
				if ($media.Separate.Count) {
					foreach ($pair in @('movies', 'Movies'), @('tv', 'Series'), @('music', 'Music'), @('downloads', 'Downloads')) {
						$path = $media.Separate[$pair[0]]
						$rows[(Get-Text $pair[1])] = if ($path) { $path } else { [IO.Path]::Combine($media.Main, $pair[0]) }
					}
				} else {
					$rows[(Get-Text SummaryFolder)] = $media.Main
				}
				$rows[(Get-Text SummaryClient)] = if ($client -eq 'none') { Get-Text NoneShort } else { $clients[$client][0] }
				$rows[(Get-Text SummaryServer)] = if ($server -eq 'none') { Get-Text NoneShort } else { $servers[$server][0] }
				$rows[(Get-Text SummaryInstall)] = "$folder $(Add-Color Soft '(docker-compose.yaml, .env)')"
				Write-Rows Accent $rows
				Write-Host "  $(Add-Color Accent $bottom)"
				Write-Host ''
				$action = if ($env:CINEPHAGE_YES -eq '1') { 'install' } else { Read-Choice 0 '' $actions '' }
				if ($action -ne 'folder') { break }
				$folder = Read-Folder $folder Get-InstallFolderProblem
			}
			if ($action -eq 'cancel') { Stop-Install (Get-Text Cancelled) }
			Initialize-MediaFolder $media
		} else {
			Write-Step (Get-Text Updating $folder)
		}

		$composeFile = Join-Path $folder 'docker-compose.yaml'
		$envFile = Join-Path $folder '.env'

		$script:docker = Find-Docker
		if (-not $script:docker) { Install-Docker }
		Start-Docker

		if ($isNew) {
			if ($action -ne 'files' -and (Invoke-Docker ps --all --quiet --filter 'name=^/?cinephage$')) {
				Stop-Install (Get-Text OtherInstall)
			}
			Write-Host ''
			[void][IO.Directory]::CreateDirectory($folder)
			Invoke-DockerQuietly (Get-Text Preparing) @(
				'run', '--rm', '--entrypoint', 'node', '--volume', "${folder}:/out", $image
				'scripts/install-stack.js', 'generate', '--media', $media.Main, '--client', $client, '--server', $server
				'--timezone', (Get-TimeZoneName), '--busy', (Get-BusyPorts), '--storage', 'volumes', '--image', $image
				$media.Separate.Keys | ForEach-Object { "--$_"; $media.Separate[$_] }
			)
			if ($folder -ne $usualFolder) { [IO.File]::WriteAllText($note, $folder) }
			if ($action -eq 'files') { return Write-Files $folder }
		}

		$compose = @('compose', '--project-directory', $folder, '--file', $composeFile)
		Write-Step (Get-Text Downloading)
		# A program that cannot be updated now still starts in its current version.
		Invoke-Docker @compose pull --ignore-pull-failures
		Write-Host ''
		Invoke-DockerQuietly (Get-Text Configuring) ($compose + '--profile', 'setup', 'run', '--rm', 'setup')

		$settings = Read-Settings $envFile
		$hasPlex = (Get-Content -LiteralPath $composeFile -Raw) -match '(?m)^  plex:'
		if ($isNew -and $hasPlex -and $env:CINEPHAGE_YES -ne '1') {
			Write-Host ''
			Write-Wrapped (Get-Text PlexClaim)
			$env:PLEX_CLAIM = (Read-Host "         $(Get-Text PlexAsk)").Trim()
		}
		try {
			Invoke-DockerQuietly (Get-Text Starting) ($compose + 'up', '--detach', '--remove-orphans')
		} finally {
			$env:PLEX_CLAIM = $null
		}

		$address = "http://localhost:$($settings.CINEPHAGE_PORT)"
		$deadline = (Get-Date).AddMinutes(5)
		$isReady = {
			try {
				# Its progress bar would draw over the animation.
				$ProgressPreference = 'SilentlyContinue'
				(Invoke-WebRequest "$address/api/health" -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200
			} catch {
				$false
			}
		}
		Wait-Until (Get-Text Waiting) { (& $isReady) -or (Get-Date) -gt $deadline }
		if (-not (& $isReady)) { Stop-Install (Get-Text NotReady $address) }
		Write-Finished (Get-Text Waiting)

		$side = Add-Color Good $edge
		Write-Host ''
		Write-Host "  $(Add-Color Good "$top  $tick $(Get-Text Done)")"
		Write-Host "  $side"
		$links = [ordered]@{ (Get-Text DoneOpen) = Add-Color Link $address }
		$network = Get-NetworkAddress
		if ($network) { $links[(Get-Text DoneNetwork)] = "http://${network}:$($settings.CINEPHAGE_PORT)" }
		$links[(Get-Text SummaryInstall)] = $folder
		Write-Rows Good $links
		# Plex and Emby create their own account; the others got this one.
		$names = [ordered]@{ qbittorrent = 'qBittorrent'; transmission = 'Transmission'; deluge = 'Deluge'; sabnzbd = 'SABnzbd'; nzbget = 'NZBGet'; jellyfin = 'Jellyfin' }
		$content = Get-Content -LiteralPath $composeFile -Raw
		$programs = @($names.Keys | Where-Object { $content -match "(?m)^  ${_}:" } | ForEach-Object { $names[$_] })
		if ($programs) {
			Write-Host "  $side"
			Write-Host "  $side  $(Add-Color Strong (Get-Text DoneLogin ($programs -join ', ')))"
			Write-Rows Good ([ordered]@{
					(Get-Text DoneUser)     = $settings.STACK_USERNAME
					(Get-Text DonePassword) = $settings.STACK_PASSWORD
				})
			Write-Host "  $side  $(Add-Color Soft (Get-Text DoneSaved $envFile))"
		}
		Write-Host "  $(Add-Color Good $bottom)"
		Write-Host ''
		Write-Host "  $(Add-Color Soft (Get-Text DoneUpdate))"
		Write-Host ''
		if ($env:CINEPHAGE_YES -ne '1') { Start-Process $address }
	}

	# This runs in the user's own window: an error must be shown, not close it.
	try {
		Install-Cinephage
	} catch [OperationCanceledException] {
		Write-Host ''
		Write-Wrapped $_.Exception.Message Warn
	} catch {
		Write-Host ''
		Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
		Write-Wrapped (Get-Text StepFailed) Warn
	}
}
