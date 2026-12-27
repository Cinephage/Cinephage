#!/usr/bin/env bash
#
# Installs Cinephage and, if wanted, a download client and a media server, on
# Linux, macOS and Proxmox.
#
#   curl -fsSL https://raw.githubusercontent.com/Cinephage/Cinephage/main/install.sh | bash
#
# Running it again updates what it installed. It must keep working in the bash
# 3.2 of macOS.
#
# An answer given in the environment is not asked for: CINEPHAGE_MEDIA,
# CINEPHAGE_CLIENT, CINEPHAGE_SERVER, and CINEPHAGE_YES=1 to skip the summary.
# CINEPHAGE_MOVIES, CINEPHAGE_TV, CINEPHAGE_MUSIC and CINEPHAGE_DOWNLOADS keep these
# folders apart.
# CINEPHAGE_DIR and CINEPHAGE_IMAGE change the install folder and the image, and
# CINEPHAGE_LANG the language (en, fr, de, es, ru), otherwise asked for once.
#
# On a Proxmox server it does the same without Docker, in a container of its own.
# CINEPHAGE_MEDIA can be "storage:size in GB" there, for a new virtual disk, and
# CINEPHAGE_SOURCE changes the .tar.gz of sources to build (file or address).

set -uo pipefail

CLIENT_IDS=(qbittorrent transmission deluge sabnzbd nzbget none)
SERVER_IDS=(jellyfin plex emby none)
LANGUAGE_IDS=(en fr de es ru)

# load_messages <language>
load_messages() {
	case "$1" in
		fr*)
			M_WELCOME="Installation de Cinephage"
			M_WELCOME_TEXT="Trois questions, puis tout s'installe tout seul."
			M_ASK_FOLDER="Où ranger les films et les séries ?"
			M_ASK_FOLDER_HELP="Un seul dossier principal : les films, les séries, la musique et les téléchargements y auront chacun leur sous-dossier. Si vous avez déjà /srv/media/movies et /srv/media/tv, choisissez /srv/media."
			M_ASK_FOLDER_PROMPT="Dossier (Entrée pour %s)"
			M_ASK_SEPARATE_PROMPT="%s (Entrée pour %s)"
			M_ONE_FOLDER="Un seul dossier pour tout"
			M_SEPARATE_FOLDERS="Des dossiers séparés pour les films, les séries, la musique et les téléchargements"
			M_ONE_FOLDER_HELP="Un film téléchargé ne prend sa place qu'une fois, même pendant son partage (seed)."
			M_SEPARATE_HELP="Pour des dossiers sur plusieurs disques. Attention : chaque téléchargement est copié vers la bibliothèque. C'est plus long, et il prend deux fois sa place tant qu'il est gardé pour le partage (seed)."
			M_MOVIES="Films"
			M_SERIES="Séries"
			M_MUSIC="Musique"
			M_ASK_MUSIC="Musique, si vous en avez"
			M_DOWNLOADS="Dossier des téléchargements"
			M_FOLDER_TWICE="il est déjà choisi pour autre chose"
			M_PVE_MIXED_OWNERS="il n'appartient pas au même utilisateur que les dossiers précédents"
			M_FOLDER_INVALID="Ce dossier ne peut pas être utilisé : %s"
			M_FOLDER_ABSOLUTE="le chemin doit commencer par /"
			M_FOLDER_DENIED="impossible d'y écrire"
			M_ASK_CLIENT="Quel programme doit télécharger ?"
			M_ASK_SERVER="Quel programme doit lire votre bibliothèque sur la TV et le téléphone ?"
			M_RECOMMENDED="conseillé"
			M_TORRENTS="torrents"
			M_USENET="Usenet, demande un abonnement payant"
			M_NONE="Aucun, ou j'en ai déjà un"
			M_JELLYFIN="gratuit, configuré pour vous"
			M_PLEX="demande un compte Plex"
			M_EMBY="certaines fonctions sont payantes"
			M_ASK_NUMBER="Votre choix (1 à %s, Entrée pour 1)"
			M_SUMMARY="Résumé"
			M_SUMMARY_FOLDER="Films et séries"
			M_SUMMARY_CLIENT="Téléchargement"
			M_SUMMARY_SERVER="Lecture"
			M_SUMMARY_INSTALL="Réglages"
			M_NONE_SHORT="aucun"
			M_CANCELLED="Rien n'a été installé."
			M_NO_TERMINAL="Ouvrez un terminal pour répondre aux questions, ou donnez les réponses avec CINEPHAGE_MEDIA, CINEPHAGE_CLIENT, CINEPHAGE_SERVER et CINEPHAGE_YES=1."
			M_DOCKER_MISSING="Cinephage fonctionne dans Docker, qui n'est pas installé sur cet ordinateur."
			M_DOCKER_ASK="Installer Docker maintenant avec son script officiel (get.docker.com) ? (O/n)"
			M_DOCKER_INSTALLING="Installation de Docker..."
			M_ASK_PASSWORD="Mot de passe de votre session (rien ne s'affiche pendant la frappe)"
			M_DOCKER_MAC="Installez Docker Desktop depuis https://www.docker.com/products/docker-desktop, ouvrez-le une fois, puis relancez cette commande."
			M_DOCKER_FAILED="Docker n'a pas pu être installé. Suivez https://docs.docker.com/engine/install/, puis relancez cette commande."
			M_DOCKER_STOPPED="Docker est installé mais ne répond pas. Démarrez-le, puis relancez cette commande."
			M_COMPOSE_MISSING="Il manque Docker Compose. Installez-le (https://docs.docker.com/compose/install/linux/), puis relancez cette commande."
			M_OTHER_INSTALL="Cinephage est déjà installé autrement sur cet ordinateur (un conteneur nommé « cinephage »). Rien n'a été changé."
			M_OLD_FOUND="Une installation précédente de Cinephage a laissé ses comptes et ses réglages sur cet ordinateur."
			M_OLD_KEEP="Les reprendre"
			M_OLD_KEEP_HELP="Vous retrouvez vos comptes, vos mots de passe et vos réglages."
			M_OLD_ERASE="Repartir de zéro"
			M_OLD_ERASE_HELP="Les comptes et les réglages sont effacés pour toujours. Vos films et vos séries restent."
			M_OLD_SURE="Effacer pour toujours les comptes et les réglages ? (o/N)"
			M_OLD_ERASING="Effacement des anciens réglages..."
			M_PORT_BUSY="Le port %s est déjà pris par un autre programme. Fermez ce programme ou redémarrez l'ordinateur, puis relancez la même commande."
			M_UPDATING="Réglages trouvés dans %s. Mise à jour et démarrage..."
			M_ACTION_INSTALL="Installer et démarrer"
			M_ACTION_FILES="Créer seulement docker-compose.yaml et .env, sans rien démarrer"
			M_ACTION_FOLDER="Enregistrer ces fichiers et les réglages dans un autre dossier"
			M_ACTION_CANCEL="Annuler"
			M_FOLDER_HAS_FILES="il contient déjà un fichier docker-compose.yaml ou .env"
			M_FILES_DONE="Les fichiers sont prêts !"
			M_FILES_START="Pour démarrer, relancez la même commande, ou celles-ci :"
			M_DOCKER_STARTING="Démarrage de Docker..."
			M_COMPOSE_ASK="Il manque Docker Compose, qui fait tourner plusieurs programmes ensemble. L'installer maintenant depuis sa page officielle (github.com/docker/compose) ? (O/n)"
			M_COMPOSE_INSTALLING="Installation de Docker Compose..."
			M_PREPARING="Téléchargement de Cinephage. La première fois prend quelques minutes..."
			M_DOWNLOADING="Téléchargement des programmes..."
			M_CONFIGURING="Réglage des programmes entre eux..."
			M_PLEX_CLAIM="Pour relier Plex à votre compte, ouvrez https://www.plex.tv/claim, connectez-vous et copiez le code."
			M_PLEX_ASK="Collez le code ici dans les 4 minutes (Entrée pour le faire plus tard)"
			M_STARTING="Démarrage..."
			M_WAITING="Cinephage se prépare..."
			M_STEP_FAILED="Cette étape a échoué. Les lignes au-dessus disent pourquoi. Vous pouvez relancer cette commande sans risque."
			M_NOT_READY="Cinephage met plus de temps que prévu. Patientez un peu, puis ouvrez %s"
			M_DONE="Cinephage est prêt !"
			M_DONE_OPEN="Continuez dans votre navigateur"
			M_DONE_NETWORK="Depuis un autre appareil de la maison"
			M_DONE_LOGIN="Connexion à %s"
			M_DONE_USER="Nom d'utilisateur"
			M_DONE_PASSWORD="Mot de passe"
			M_DONE_SAVED="Ces identifiants sont aussi gardés dans %s"
			M_DONE_UPDATE="Pour mettre à jour plus tard, relancez la même commande."
			M_UNRAID="Sur Unraid, installez Cinephage depuis l'onglet Apps : cherchez « cinephage ». Ce qui serait installé d'ici disparaîtrait au prochain redémarrage."
			M_SYNOLOGY="Sur un Synology, Cinephage s'installe depuis Container Manager. Suivez cette page : %s"
			M_PVE_ROOT="Lancez cette commande en tant que root sur le serveur Proxmox."
			M_PVE_TEXT="Ce serveur est un Proxmox : tout sera installé dans un conteneur LXC à part, sans Docker."
			M_PVE_FOLDER="Un dossier de ce serveur"
			M_PVE_DISK="Un nouveau disque virtuel dans %s (%s Go libres)"
			M_PVE_DISK_SIZE="Taille en Go (Entrée pour %s)"
			M_PVE_OWNER="Ce dossier et son contenu appartiennent à root : le conteneur ne pourrait pas y écrire. Les donner à Cinephage ? (O/n)"
			M_PVE_SYSTEM_FOLDER="il appartient au système, choisissez plutôt un dossier à l'intérieur"
			M_PVE_COMMA="son nom contient une virgule, ce que Proxmox refuse"
			M_PVE_NO_STORAGE="Aucun stockage de ce Proxmox n'accepte de conteneur. Autorisez « Conteneur » sur l'un d'eux (Centre de données > Stockage), puis relancez cette commande."
			M_PVE_OTHER="Le conteneur %s s'appelle déjà « cinephage » et ne vient pas d'ici. Rien n'a été changé. S'il vient des scripts communautaires, tapez update dans sa console pour le mettre à jour."
			M_PVE_CREATING="Création du conteneur..."
			M_PVE_NO_NETWORK="Le conteneur %s n'a pas accès à Internet. Vérifiez son réseau dans Proxmox, puis relancez cette commande."
			M_PVE_SOURCES="Téléchargement de Cinephage..."
			M_PVE_SYSTEM="Installation des outils du système. Cela prend quelques minutes..."
			M_PVE_PROGRAMS="Installation des programmes..."
			M_PVE_BUILDING="Construction de Cinephage. Cela prend quelques minutes..."
			M_PVE_CONTAINER="Conteneur"
			;;
		de*)
			M_WELCOME="Cinephage-Installation"
			M_WELCOME_TEXT="Drei Fragen, dann installiert sich alles von selbst."
			M_ASK_FOLDER="Wo sollen Filme und Serien gespeichert werden?"
			M_ASK_FOLDER_HELP="Ein einziger Hauptordner: Filme, Serien, Musik und Downloads bekommen darin je einen Unterordner. Wenn Sie schon /srv/media/movies und /srv/media/tv haben, wählen Sie /srv/media."
			M_ASK_FOLDER_PROMPT="Ordner (Enter für %s)"
			M_ASK_SEPARATE_PROMPT="%s (Enter für %s)"
			M_ONE_FOLDER="Ein einziger Ordner für alles"
			M_SEPARATE_FOLDERS="Getrennte Ordner für Filme, Serien, Musik und Downloads"
			M_ONE_FOLDER_HELP="Ein geladener Film belegt seinen Platz nur einmal, auch solange er noch geteilt wird (Seeding)."
			M_SEPARATE_HELP="Für Ordner auf mehreren Festplatten. Achtung: Jeder Download wird in die Bibliothek kopiert. Das dauert länger, und er belegt doppelt Platz, solange er zum Teilen (Seeding) behalten wird."
			M_MOVIES="Filme"
			M_SERIES="Serien"
			M_MUSIC="Musik"
			M_ASK_MUSIC="Musik, falls vorhanden"
			M_DOWNLOADS="Download-Ordner"
			M_FOLDER_TWICE="er ist schon für etwas anderes gewählt"
			M_PVE_MIXED_OWNERS="er gehört nicht demselben Benutzer wie die vorigen Ordner"
			M_FOLDER_INVALID="Dieser Ordner kann nicht verwendet werden: %s"
			M_FOLDER_ABSOLUTE="der Pfad muss mit / beginnen"
			M_FOLDER_DENIED="dort kann nicht geschrieben werden"
			M_ASK_CLIENT="Welches Programm soll herunterladen?"
			M_ASK_SERVER="Welches Programm soll Ihre Bibliothek auf TV und Handy abspielen?"
			M_RECOMMENDED="empfohlen"
			M_TORRENTS="Torrents"
			M_USENET="Usenet, braucht ein kostenpflichtiges Abo"
			M_NONE="Keines, oder ich habe schon eines"
			M_JELLYFIN="kostenlos, wird für Sie eingerichtet"
			M_PLEX="braucht ein Plex-Konto"
			M_EMBY="einige Funktionen sind kostenpflichtig"
			M_ASK_NUMBER="Ihre Wahl (1 bis %s, Enter für 1)"
			M_SUMMARY="Übersicht"
			M_SUMMARY_FOLDER="Filme und Serien"
			M_SUMMARY_CLIENT="Downloads"
			M_SUMMARY_SERVER="Wiedergabe"
			M_SUMMARY_INSTALL="Einstellungen"
			M_NONE_SHORT="keines"
			M_CANCELLED="Es wurde nichts installiert."
			M_NO_TERMINAL="Öffnen Sie ein Terminal, um die Fragen zu beantworten, oder geben Sie die Antworten mit CINEPHAGE_MEDIA, CINEPHAGE_CLIENT, CINEPHAGE_SERVER und CINEPHAGE_YES=1 an."
			M_DOCKER_MISSING="Cinephage läuft in Docker, das auf diesem Computer nicht installiert ist."
			M_DOCKER_ASK="Docker jetzt mit dem offiziellen Skript (get.docker.com) installieren? (J/n)"
			M_DOCKER_INSTALLING="Docker wird installiert..."
			M_ASK_PASSWORD="Passwort Ihres Benutzerkontos (beim Tippen wird nichts angezeigt)"
			M_DOCKER_MAC="Installieren Sie Docker Desktop von https://www.docker.com/products/docker-desktop, öffnen Sie es einmal und führen Sie diesen Befehl dann erneut aus."
			M_DOCKER_FAILED="Docker konnte nicht installiert werden. Folgen Sie https://docs.docker.com/engine/install/ und führen Sie diesen Befehl dann erneut aus."
			M_DOCKER_STOPPED="Docker ist installiert, antwortet aber nicht. Starten Sie es und führen Sie diesen Befehl dann erneut aus."
			M_COMPOSE_MISSING="Docker Compose fehlt. Installieren Sie es (https://docs.docker.com/compose/install/linux/) und führen Sie diesen Befehl dann erneut aus."
			M_OTHER_INSTALL="Cinephage ist auf diesem Computer schon auf andere Weise installiert (ein Container namens \"cinephage\"). Es wurde nichts geändert."
			M_OLD_FOUND="Eine frühere Installation von Cinephage hat ihre Konten und Einstellungen auf diesem Computer hinterlassen."
			M_OLD_KEEP="Weiterverwenden"
			M_OLD_KEEP_HELP="Ihre Konten, Passwörter und Einstellungen sind wieder da."
			M_OLD_ERASE="Neu anfangen"
			M_OLD_ERASE_HELP="Konten und Einstellungen werden für immer gelöscht. Ihre Filme und Serien bleiben."
			M_OLD_SURE="Konten und Einstellungen für immer löschen? (j/N)"
			M_OLD_ERASING="Alte Einstellungen werden gelöscht..."
			M_PORT_BUSY="Der Port %s wird schon von einem anderen Programm benutzt. Schließen Sie dieses Programm oder starten Sie den Computer neu, und führen Sie dann denselben Befehl erneut aus."
			M_UPDATING="Einstellungen in %s gefunden. Aktualisierung und Start..."
			M_ACTION_INSTALL="Installieren und starten"
			M_ACTION_FILES="Nur docker-compose.yaml und .env erstellen, ohne etwas zu starten"
			M_ACTION_FOLDER="Diese Dateien und die Einstellungen in einem anderen Ordner speichern"
			M_ACTION_CANCEL="Abbrechen"
			M_FOLDER_HAS_FILES="er enthält schon eine Datei docker-compose.yaml oder .env"
			M_FILES_DONE="Die Dateien sind bereit!"
			M_FILES_START="Zum Starten führen Sie denselben Befehl erneut aus oder diese:"
			M_DOCKER_STARTING="Docker wird gestartet..."
			M_COMPOSE_ASK="Es fehlt Docker Compose, das mehrere Programme zusammen ausführt. Jetzt von der offiziellen Seite (github.com/docker/compose) installieren? (J/n)"
			M_COMPOSE_INSTALLING="Docker Compose wird installiert..."
			M_PREPARING="Cinephage wird heruntergeladen. Beim ersten Mal dauert das einige Minuten..."
			M_DOWNLOADING="Die Programme werden heruntergeladen..."
			M_CONFIGURING="Die Programme werden miteinander verbunden..."
			M_PLEX_CLAIM="Um Plex mit Ihrem Konto zu verbinden, öffnen Sie https://www.plex.tv/claim, melden Sie sich an und kopieren Sie den Code."
			M_PLEX_ASK="Fügen Sie den Code innerhalb von 4 Minuten hier ein (Enter, um es später zu tun)"
			M_STARTING="Start..."
			M_WAITING="Cinephage bereitet sich vor..."
			M_STEP_FAILED="Dieser Schritt ist fehlgeschlagen. Die Zeilen darüber nennen den Grund. Sie können diesen Befehl gefahrlos erneut ausführen."
			M_NOT_READY="Cinephage braucht länger als erwartet. Warten Sie etwas und öffnen Sie dann %s"
			M_DONE="Cinephage ist bereit!"
			M_DONE_OPEN="Weiter geht es im Browser"
			M_DONE_NETWORK="Von einem anderen Gerät im Haus"
			M_DONE_LOGIN="Anmeldung für %s"
			M_DONE_USER="Benutzername"
			M_DONE_PASSWORD="Passwort"
			M_DONE_SAVED="Diese Zugangsdaten stehen auch in %s"
			M_DONE_UPDATE="Zum Aktualisieren führen Sie später denselben Befehl erneut aus."
			M_UNRAID="Unter Unraid installieren Sie Cinephage über den Reiter Apps: Suchen Sie nach »cinephage«. Was von hier aus installiert würde, wäre nach dem nächsten Neustart weg."
			M_SYNOLOGY="Auf einem Synology wird Cinephage über den Container Manager installiert. Folgen Sie dieser Seite: %s"
			M_PVE_ROOT="Führen Sie diesen Befehl als root auf dem Proxmox-Server aus."
			M_PVE_TEXT="Dieser Server ist ein Proxmox: Alles wird in einem eigenen LXC-Container installiert, ohne Docker."
			M_PVE_FOLDER="Ein Ordner dieses Servers"
			M_PVE_DISK="Eine neue virtuelle Festplatte in %s (%s GB frei)"
			M_PVE_DISK_SIZE="Größe in GB (Enter für %s)"
			M_PVE_OWNER="Dieser Ordner und sein Inhalt gehören root: Der Container könnte dort nicht schreiben. Cinephage übergeben? (J/n)"
			M_PVE_SYSTEM_FOLDER="er gehört zum System, wählen Sie lieber einen Ordner darin"
			M_PVE_COMMA="sein Name enthält ein Komma, das Proxmox nicht annimmt"
			M_PVE_NO_STORAGE="Kein Speicher dieses Proxmox nimmt Container an. Erlauben Sie »Container« auf einem davon (Rechenzentrum > Speicher) und führen Sie den Befehl erneut aus."
			M_PVE_OTHER="Der Container %s heißt schon »cinephage« und stammt nicht von hier. Es wurde nichts geändert. Stammt er von den Community-Skripten, geben Sie zum Aktualisieren in seiner Konsole update ein."
			M_PVE_CREATING="Container wird erstellt..."
			M_PVE_NO_NETWORK="Der Container %s hat keinen Zugang zum Internet. Prüfen Sie sein Netzwerk in Proxmox und führen Sie den Befehl erneut aus."
			M_PVE_SOURCES="Cinephage wird heruntergeladen..."
			M_PVE_SYSTEM="Systemwerkzeuge werden installiert. Das dauert einige Minuten..."
			M_PVE_PROGRAMS="Programme werden installiert..."
			M_PVE_BUILDING="Cinephage wird gebaut. Das dauert einige Minuten..."
			M_PVE_CONTAINER="Container"
			;;
		es*)
			M_WELCOME="Instalación de Cinephage"
			M_WELCOME_TEXT="Tres preguntas y todo se instala solo."
			M_ASK_FOLDER="¿Dónde guardar las películas y las series?"
			M_ASK_FOLDER_HELP="Una sola carpeta principal: las películas, las series, la música y las descargas tendrán cada una su subcarpeta. Si ya tiene /srv/media/movies y /srv/media/tv, elija /srv/media."
			M_ASK_FOLDER_PROMPT="Carpeta (Intro para %s)"
			M_ASK_SEPARATE_PROMPT="%s (Intro para %s)"
			M_ONE_FOLDER="Una sola carpeta para todo"
			M_SEPARATE_FOLDERS="Carpetas separadas para películas, series, música y descargas"
			M_ONE_FOLDER_HELP="Una película descargada ocupa su espacio una sola vez, incluso mientras se comparte (seed)."
			M_SEPARATE_HELP="Para carpetas en varios discos. Atención: cada descarga se copia a la biblioteca. Tarda más y ocupa el doble mientras se conserve para compartirla (seed)."
			M_MOVIES="Películas"
			M_SERIES="Series"
			M_MUSIC="Música"
			M_ASK_MUSIC="Música, si tiene"
			M_DOWNLOADS="Carpeta de descargas"
			M_FOLDER_TWICE="ya está elegida para otra cosa"
			M_PVE_MIXED_OWNERS="no pertenece al mismo usuario que las carpetas anteriores"
			M_FOLDER_INVALID="No se puede usar esta carpeta: %s"
			M_FOLDER_ABSOLUTE="la ruta debe empezar por /"
			M_FOLDER_DENIED="no se puede escribir en ella"
			M_ASK_CLIENT="¿Qué programa debe descargar?"
			M_ASK_SERVER="¿Qué programa debe reproducir su biblioteca en la TV y el móvil?"
			M_RECOMMENDED="recomendado"
			M_TORRENTS="torrents"
			M_USENET="Usenet, requiere una suscripción de pago"
			M_NONE="Ninguno, o ya tengo uno"
			M_JELLYFIN="gratis, se configura solo"
			M_PLEX="requiere una cuenta de Plex"
			M_EMBY="algunas funciones son de pago"
			M_ASK_NUMBER="Su elección (1 a %s, Intro para 1)"
			M_SUMMARY="Resumen"
			M_SUMMARY_FOLDER="Películas y series"
			M_SUMMARY_CLIENT="Descargas"
			M_SUMMARY_SERVER="Reproducción"
			M_SUMMARY_INSTALL="Ajustes"
			M_NONE_SHORT="ninguno"
			M_CANCELLED="No se ha instalado nada."
			M_NO_TERMINAL="Abra un terminal para responder a las preguntas, o dé las respuestas con CINEPHAGE_MEDIA, CINEPHAGE_CLIENT, CINEPHAGE_SERVER y CINEPHAGE_YES=1."
			M_DOCKER_MISSING="Cinephage funciona dentro de Docker, que no está instalado en este equipo."
			M_DOCKER_ASK="¿Instalar Docker ahora con su script oficial (get.docker.com)? (S/n)"
			M_DOCKER_INSTALLING="Instalando Docker..."
			M_ASK_PASSWORD="Contraseña de su sesión (no se ve nada al escribir)"
			M_DOCKER_MAC="Instale Docker Desktop desde https://www.docker.com/products/docker-desktop, ábralo una vez y vuelva a ejecutar este comando."
			M_DOCKER_FAILED="No se ha podido instalar Docker. Siga https://docs.docker.com/engine/install/ y vuelva a ejecutar este comando."
			M_DOCKER_STOPPED="Docker está instalado pero no responde. Inícielo y vuelva a ejecutar este comando."
			M_COMPOSE_MISSING="Falta Docker Compose. Instálelo (https://docs.docker.com/compose/install/linux/) y vuelva a ejecutar este comando."
			M_OTHER_INSTALL="Cinephage ya está instalado de otra forma en este equipo (un contenedor llamado \"cinephage\"). No se ha cambiado nada."
			M_OLD_FOUND="Una instalación anterior de Cinephage dejó sus cuentas y ajustes en este equipo."
			M_OLD_KEEP="Recuperarlos"
			M_OLD_KEEP_HELP="Vuelve a tener sus cuentas, contraseñas y ajustes."
			M_OLD_ERASE="Empezar de cero"
			M_OLD_ERASE_HELP="Las cuentas y los ajustes se borran para siempre. Sus películas y series se conservan."
			M_OLD_SURE="¿Borrar para siempre las cuentas y los ajustes? (s/N)"
			M_OLD_ERASING="Borrando los ajustes antiguos..."
			M_PORT_BUSY="El puerto %s ya lo usa otro programa. Cierre ese programa o reinicie el equipo, y vuelva a ejecutar el mismo comando."
			M_UPDATING="Ajustes encontrados en %s. Actualizando e iniciando..."
			M_ACTION_INSTALL="Instalar e iniciar"
			M_ACTION_FILES="Crear solo docker-compose.yaml y .env, sin iniciar nada"
			M_ACTION_FOLDER="Guardar estos archivos y los ajustes en otra carpeta"
			M_ACTION_CANCEL="Cancelar"
			M_FOLDER_HAS_FILES="ya contiene un archivo docker-compose.yaml o .env"
			M_FILES_DONE="¡Los archivos están listos!"
			M_FILES_START="Para iniciar, vuelva a ejecutar el mismo comando o estos:"
			M_DOCKER_STARTING="Iniciando Docker..."
			M_COMPOSE_ASK="Falta Docker Compose, que hace funcionar varios programas juntos. ¿Instalarlo ahora desde su página oficial (github.com/docker/compose)? (S/n)"
			M_COMPOSE_INSTALLING="Instalando Docker Compose..."
			M_PREPARING="Descargando Cinephage. La primera vez tarda unos minutos..."
			M_DOWNLOADING="Descargando los programas..."
			M_CONFIGURING="Conectando los programas entre sí..."
			M_PLEX_CLAIM="Para vincular Plex a su cuenta, abra https://www.plex.tv/claim, inicie sesión y copie el código."
			M_PLEX_ASK="Pegue el código aquí en menos de 4 minutos (Intro para hacerlo más tarde)"
			M_STARTING="Iniciando..."
			M_WAITING="Cinephage se está preparando..."
			M_STEP_FAILED="Este paso ha fallado. Las líneas de arriba explican por qué. Puede volver a ejecutar este comando sin riesgo."
			M_NOT_READY="Cinephage tarda más de lo previsto. Espere un poco y abra %s"
			M_DONE="¡Cinephage está listo!"
			M_DONE_OPEN="Continúe en su navegador"
			M_DONE_NETWORK="Desde otro dispositivo de la casa"
			M_DONE_LOGIN="Acceso a %s"
			M_DONE_USER="Usuario"
			M_DONE_PASSWORD="Contraseña"
			M_DONE_SAVED="Estos datos también se guardan en %s"
			M_DONE_UPDATE="Para actualizar más adelante, vuelva a ejecutar el mismo comando."
			M_UNRAID="En Unraid, instale Cinephage desde la pestaña Apps: busque «cinephage». Lo que se instalara desde aquí desaparecería al reiniciar."
			M_SYNOLOGY="En un Synology, Cinephage se instala desde Container Manager. Siga esta página: %s"
			M_PVE_ROOT="Ejecute este comando como root en el servidor Proxmox."
			M_PVE_TEXT="Este servidor es un Proxmox: todo se instalará en un contenedor LXC aparte, sin Docker."
			M_PVE_FOLDER="Una carpeta de este servidor"
			M_PVE_DISK="Un nuevo disco virtual en %s (%s GB libres)"
			M_PVE_DISK_SIZE="Tamaño en GB (Intro para %s)"
			M_PVE_OWNER="Esta carpeta y su contenido pertenecen a root: el contenedor no podría escribir en ella. ¿Dárselos a Cinephage? (S/n)"
			M_PVE_SYSTEM_FOLDER="pertenece al sistema, elija mejor una carpeta dentro de ella"
			M_PVE_COMMA="su nombre contiene una coma, que Proxmox no acepta"
			M_PVE_NO_STORAGE="Ningún almacenamiento de este Proxmox admite contenedores. Permita «Contenedor» en uno de ellos (Centro de datos > Almacenamiento) y vuelva a ejecutar este comando."
			M_PVE_OTHER="El contenedor %s ya se llama «cinephage» y no viene de aquí. No se ha cambiado nada. Si viene de los scripts de la comunidad, escriba update en su consola para actualizarlo."
			M_PVE_CREATING="Creando el contenedor..."
			M_PVE_NO_NETWORK="El contenedor %s no tiene acceso a Internet. Compruebe su red en Proxmox y vuelva a ejecutar este comando."
			M_PVE_SOURCES="Descargando Cinephage..."
			M_PVE_SYSTEM="Instalando las herramientas del sistema. Tarda unos minutos..."
			M_PVE_PROGRAMS="Instalando los programas..."
			M_PVE_BUILDING="Construyendo Cinephage. Tarda unos minutos..."
			M_PVE_CONTAINER="Contenedor"
			;;
		ru*)
			M_WELCOME="Установка Cinephage"
			M_WELCOME_TEXT="Три вопроса, и всё установится само."
			M_ASK_FOLDER="Где хранить фильмы и сериалы?"
			M_ASK_FOLDER_HELP="Одна главная папка: для фильмов, сериалов, музыки и загрузок в ней будут отдельные папки. Если у вас уже есть /srv/media/movies и /srv/media/tv, выберите /srv/media."
			M_ASK_FOLDER_PROMPT="Папка (Enter — %s)"
			M_ASK_SEPARATE_PROMPT="%s (Enter — %s)"
			M_ONE_FOLDER="Одна папка для всего"
			M_SEPARATE_FOLDERS="Отдельные папки для фильмов, сериалов, музыки и загрузок"
			M_ONE_FOLDER_HELP="Загруженный фильм занимает место только один раз, даже пока он на раздаче."
			M_SEPARATE_HELP="Для папок на разных дисках. Внимание: каждая загрузка копируется в библиотеку. Это дольше, и она занимает вдвое больше места, пока остаётся на раздаче."
			M_MOVIES="Фильмы"
			M_SERIES="Сериалы"
			M_MUSIC="Музыка"
			M_ASK_MUSIC="Музыка, если есть"
			M_DOWNLOADS="Папка загрузок"
			M_FOLDER_TWICE="она уже выбрана для другого"
			M_PVE_MIXED_OWNERS="она принадлежит не тому пользователю, что предыдущие папки"
			M_FOLDER_INVALID="Эту папку использовать нельзя: %s"
			M_FOLDER_ABSOLUTE="путь должен начинаться с /"
			M_FOLDER_DENIED="в неё нельзя записывать"
			M_ASK_CLIENT="Какая программа будет загружать?"
			M_ASK_SERVER="Какая программа будет показывать вашу библиотеку на ТВ и телефоне?"
			M_RECOMMENDED="рекомендуем"
			M_TORRENTS="торренты"
			M_USENET="Usenet, нужна платная подписка"
			M_NONE="Никакая, или уже есть своя"
			M_JELLYFIN="бесплатно, настроится сама"
			M_PLEX="нужна учётная запись Plex"
			M_EMBY="часть функций платная"
			M_ASK_NUMBER="Ваш выбор (от 1 до %s, Enter — 1)"
			M_SUMMARY="Итог"
			M_SUMMARY_FOLDER="Фильмы и сериалы"
			M_SUMMARY_CLIENT="Загрузки"
			M_SUMMARY_SERVER="Просмотр"
			M_SUMMARY_INSTALL="Настройки"
			M_NONE_SHORT="нет"
			M_CANCELLED="Ничего не установлено."
			M_NO_TERMINAL="Откройте терминал, чтобы ответить на вопросы, или задайте ответы через CINEPHAGE_MEDIA, CINEPHAGE_CLIENT, CINEPHAGE_SERVER и CINEPHAGE_YES=1."
			M_DOCKER_MISSING="Cinephage работает в Docker, а на этом компьютере он не установлен."
			M_DOCKER_ASK="Установить Docker сейчас его официальным скриптом (get.docker.com)? (Д/н)"
			M_DOCKER_INSTALLING="Установка Docker..."
			M_ASK_PASSWORD="Пароль вашей учётной записи (при вводе ничего не видно)"
			M_DOCKER_MAC="Установите Docker Desktop с https://www.docker.com/products/docker-desktop, откройте его один раз и запустите эту команду снова."
			M_DOCKER_FAILED="Не удалось установить Docker. Следуйте https://docs.docker.com/engine/install/ и запустите эту команду снова."
			M_DOCKER_STOPPED="Docker установлен, но не отвечает. Запустите его, а затем снова эту команду."
			M_COMPOSE_MISSING="Не хватает Docker Compose. Установите его (https://docs.docker.com/compose/install/linux/) и запустите эту команду снова."
			M_OTHER_INSTALL="Cinephage уже установлен на этом компьютере другим способом (контейнер \"cinephage\"). Ничего не изменено."
			M_OLD_FOUND="Прежняя установка Cinephage оставила на этом компьютере свои учётные записи и настройки."
			M_OLD_KEEP="Использовать их"
			M_OLD_KEEP_HELP="Ваши учётные записи, пароли и настройки вернутся."
			M_OLD_ERASE="Начать с нуля"
			M_OLD_ERASE_HELP="Учётные записи и настройки будут удалены навсегда. Фильмы и сериалы останутся."
			M_OLD_SURE="Удалить учётные записи и настройки навсегда? (д/Н)"
			M_OLD_ERASING="Удаление старых настроек..."
			M_PORT_BUSY="Порт %s уже занят другой программой. Закройте её или перезагрузите компьютер, затем запустите ту же команду снова."
			M_UPDATING="Настройки найдены в %s. Обновление и запуск..."
			M_ACTION_INSTALL="Установить и запустить"
			M_ACTION_FILES="Только создать docker-compose.yaml и .env, ничего не запуская"
			M_ACTION_FOLDER="Сохранить эти файлы и настройки в другой папке"
			M_ACTION_CANCEL="Отмена"
			M_FOLDER_HAS_FILES="в ней уже есть файл docker-compose.yaml или .env"
			M_FILES_DONE="Файлы готовы!"
			M_FILES_START="Чтобы запустить, выполните ту же команду снова или эти:"
			M_DOCKER_STARTING="Запуск Docker..."
			M_COMPOSE_ASK="Не хватает Docker Compose, который запускает несколько программ вместе. Установить его сейчас с официальной страницы (github.com/docker/compose)? (Д/н)"
			M_COMPOSE_INSTALLING="Установка Docker Compose..."
			M_PREPARING="Загрузка Cinephage. В первый раз это займёт несколько минут..."
			M_DOWNLOADING="Загрузка программ..."
			M_CONFIGURING="Настройка связи между программами..."
			M_PLEX_CLAIM="Чтобы связать Plex с вашей учётной записью, откройте https://www.plex.tv/claim, войдите и скопируйте код."
			M_PLEX_ASK="Вставьте код сюда в течение 4 минут (Enter — сделать позже)"
			M_STARTING="Запуск..."
			M_WAITING="Cinephage готовится..."
			M_STEP_FAILED="Этот шаг не удался. Причина указана в строках выше. Команду можно спокойно запустить снова."
			M_NOT_READY="Cinephage запускается дольше обычного. Подождите немного и откройте %s"
			M_DONE="Cinephage готов!"
			M_DONE_OPEN="Продолжите в браузере"
			M_DONE_NETWORK="С другого устройства дома"
			M_DONE_LOGIN="Вход в %s"
			M_DONE_USER="Имя пользователя"
			M_DONE_PASSWORD="Пароль"
			M_DONE_SAVED="Эти данные также сохранены в %s"
			M_DONE_UPDATE="Чтобы обновить позже, запустите ту же команду снова."
			M_UNRAID="В Unraid установите Cinephage на вкладке Apps: найдите «cinephage». Всё, что установлено отсюда, исчезнет после перезагрузки."
			M_SYNOLOGY="На Synology Cinephage устанавливается через Container Manager. Следуйте этой странице: %s"
			M_PVE_ROOT="Запустите эту команду от имени root на сервере Proxmox."
			M_PVE_TEXT="Это сервер Proxmox: всё будет установлено в отдельный контейнер LXC, без Docker."
			M_PVE_FOLDER="Папка на этом сервере"
			M_PVE_DISK="Новый виртуальный диск в %s (свободно %s ГБ)"
			M_PVE_DISK_SIZE="Размер в ГБ (Enter — %s)"
			M_PVE_OWNER="Эта папка и её содержимое принадлежат root: контейнер не сможет в неё писать. Передать их Cinephage? (Д/н)"
			M_PVE_SYSTEM_FOLDER="она принадлежит системе, выберите папку внутри неё"
			M_PVE_COMMA="в её названии есть запятая, а Proxmox это не принимает"
			M_PVE_NO_STORAGE="Ни одно хранилище этого Proxmox не принимает контейнеры. Разрешите «Контейнер» в одном из них (Датацентр > Хранилище) и запустите команду снова."
			M_PVE_OTHER="Контейнер %s уже называется «cinephage» и создан не здесь. Ничего не изменено. Если он из скриптов сообщества, введите update в его консоли, чтобы обновить его."
			M_PVE_CREATING="Создание контейнера..."
			M_PVE_NO_NETWORK="У контейнера %s нет доступа к Интернету. Проверьте его сеть в Proxmox и запустите команду снова."
			M_PVE_SOURCES="Загрузка Cinephage..."
			M_PVE_SYSTEM="Установка системных инструментов. Это займёт несколько минут..."
			M_PVE_PROGRAMS="Установка программ..."
			M_PVE_BUILDING="Сборка Cinephage. Это займёт несколько минут..."
			M_PVE_CONTAINER="Контейнер"
			;;
		*)
			M_WELCOME="Cinephage installer"
			M_WELCOME_TEXT="Three questions, then everything installs by itself."
			M_ASK_FOLDER="Where should movies and series be kept?"
			M_ASK_FOLDER_HELP="One main folder, with movies, series, music and downloads each in a folder inside it. If you already have /srv/media/movies and /srv/media/tv, choose /srv/media."
			M_ASK_FOLDER_PROMPT="Folder (Enter for %s)"
			M_ASK_SEPARATE_PROMPT="%s (Enter for %s)"
			M_ONE_FOLDER="One folder for everything"
			M_SEPARATE_FOLDERS="Separate folders for movies, series, music and downloads"
			M_ONE_FOLDER_HELP="A downloaded movie takes its space only once, even while it is still seeding."
			M_SEPARATE_HELP="For folders on several disks. Careful: each download is copied to the library. It takes longer, and twice the space for as long as it is kept for seeding."
			M_MOVIES="Movies"
			M_SERIES="Series"
			M_MUSIC="Music"
			M_ASK_MUSIC="Music, if you have any"
			M_DOWNLOADS="Downloads folder"
			M_FOLDER_TWICE="it is already chosen for something else"
			M_PVE_MIXED_OWNERS="it does not belong to the same user as the folders before it"
			M_FOLDER_INVALID="This folder cannot be used: %s"
			M_FOLDER_ABSOLUTE="the path must start with /"
			M_FOLDER_DENIED="it cannot be written to"
			M_ASK_CLIENT="Which program should download?"
			M_ASK_SERVER="Which program should play your library on your TV and phone?"
			M_RECOMMENDED="recommended"
			M_TORRENTS="torrents"
			M_USENET="Usenet, needs a paid subscription"
			M_NONE="None, or I already have one"
			M_JELLYFIN="free, set up for you"
			M_PLEX="needs a Plex account"
			M_EMBY="some features are paid"
			M_ASK_NUMBER="Your choice (1 to %s, Enter for 1)"
			M_SUMMARY="Summary"
			M_SUMMARY_FOLDER="Movies and series"
			M_SUMMARY_CLIENT="Downloads"
			M_SUMMARY_SERVER="Playback"
			M_SUMMARY_INSTALL="Settings"
			M_NONE_SHORT="none"
			M_CANCELLED="Nothing was installed."
			M_NO_TERMINAL="Open a terminal to answer the questions, or give the answers with CINEPHAGE_MEDIA, CINEPHAGE_CLIENT, CINEPHAGE_SERVER and CINEPHAGE_YES=1."
			M_DOCKER_MISSING="Cinephage runs inside Docker, which is not installed on this computer."
			M_DOCKER_ASK="Install Docker now with its official script (get.docker.com)? (Y/n)"
			M_DOCKER_INSTALLING="Installing Docker..."
			M_ASK_PASSWORD="Password of your session (nothing shows while you type)"
			M_DOCKER_MAC="Install Docker Desktop from https://www.docker.com/products/docker-desktop, open it once, then run this command again."
			M_DOCKER_FAILED="Docker could not be installed. Follow https://docs.docker.com/engine/install/, then run this command again."
			M_DOCKER_STOPPED="Docker is installed but does not answer. Start it, then run this command again."
			M_COMPOSE_MISSING="Docker Compose is missing. Install it (https://docs.docker.com/compose/install/linux/), then run this command again."
			M_OTHER_INSTALL="Cinephage is already installed another way on this computer (a container named \"cinephage\"). Nothing was changed."
			M_OLD_FOUND="An earlier install of Cinephage left its accounts and settings on this computer."
			M_OLD_KEEP="Use them again"
			M_OLD_KEEP_HELP="You get your accounts, passwords and settings back."
			M_OLD_ERASE="Start from scratch"
			M_OLD_ERASE_HELP="The accounts and settings are erased for good. Your movies and series stay."
			M_OLD_SURE="Erase the accounts and settings for good? (y/N)"
			M_OLD_ERASING="Erasing the old settings..."
			M_PORT_BUSY="Port %s is already used by another program. Close that program or restart the computer, then run the same command again."
			M_UPDATING="Settings found in %s. Updating and starting..."
			M_ACTION_INSTALL="Install and start"
			M_ACTION_FILES="Only create docker-compose.yaml and .env, without starting anything"
			M_ACTION_FOLDER="Save these files and the settings in another folder"
			M_ACTION_CANCEL="Cancel"
			M_FOLDER_HAS_FILES="it already contains a docker-compose.yaml or .env file"
			M_FILES_DONE="The files are ready!"
			M_FILES_START="To start, run the same command again, or these:"
			M_DOCKER_STARTING="Starting Docker..."
			M_COMPOSE_ASK="Docker Compose, which Docker needs to run several programs together, is missing. Install it now from its official page (github.com/docker/compose)? (Y/n)"
			M_COMPOSE_INSTALLING="Installing Docker Compose..."
			M_PREPARING="Downloading Cinephage. The first time takes a few minutes..."
			M_DOWNLOADING="Downloading the programs..."
			M_CONFIGURING="Connecting the programs to each other..."
			M_PLEX_CLAIM="To link Plex to your account, open https://www.plex.tv/claim, sign in and copy the code."
			M_PLEX_ASK="Paste the code here within 4 minutes (Enter to do it later)"
			M_STARTING="Starting..."
			M_WAITING="Cinephage is getting ready..."
			M_STEP_FAILED="This step failed. The lines above say why. You can run this command again safely."
			M_NOT_READY="Cinephage is taking longer than expected. Wait a little, then open %s"
			M_DONE="Cinephage is ready!"
			M_DONE_OPEN="Continue in your browser"
			M_DONE_NETWORK="From another device at home"
			M_DONE_LOGIN="Login for %s"
			M_DONE_USER="User name"
			M_DONE_PASSWORD="Password"
			M_DONE_SAVED="This login is also saved in %s"
			M_DONE_UPDATE="To update later, run the same command again."
			M_UNRAID="On Unraid, install Cinephage from the Apps tab: search for 'cinephage'. Anything installed from here would be gone after the next restart."
			M_SYNOLOGY="On a Synology, Cinephage is installed from Container Manager. Follow this page: %s"
			M_PVE_ROOT="Run this command as root on the Proxmox server."
			M_PVE_TEXT="This server runs Proxmox: everything goes in an LXC container of its own, without Docker."
			M_PVE_FOLDER="A folder of this server"
			M_PVE_DISK="A new virtual disk in %s (%s GB free)"
			M_PVE_DISK_SIZE="Size in GB (Enter for %s)"
			M_PVE_OWNER="This folder and what is in it belong to root: the container could not write there. Give them to Cinephage? (Y/n)"
			M_PVE_SYSTEM_FOLDER="it belongs to the system, choose a folder inside it instead"
			M_PVE_COMMA="its name has a comma, which Proxmox does not accept"
			M_PVE_NO_STORAGE="No storage of this Proxmox accepts containers. Allow 'Container' on one of them (Datacenter > Storage), then run this command again."
			M_PVE_OTHER="Container %s is already called 'cinephage' and was not made here. Nothing was changed. If it comes from the community scripts, type update in its console to update it."
			M_PVE_CREATING="Creating the container..."
			M_PVE_NO_NETWORK="Container %s has no access to the Internet. Check its network in Proxmox, then run this command again."
			M_PVE_SOURCES="Downloading Cinephage..."
			M_PVE_SYSTEM="Installing the tools of the system. This takes a few minutes..."
			M_PVE_PROGRAMS="Installing the programs..."
			M_PVE_BUILDING="Building Cinephage. This takes a few minutes..."
			M_PVE_CONTAINER="Container"
			;;
	esac
}

# ---- Looks -------------------------------------------------------------------

# shellcheck disable=SC2059 # the formats are the messages above
say() {
	local format="$1"
	shift
	printf "$format\n" "$@"
}

# Colours and movement are only for a person who looks at a terminal.
IS_LIVE=0
ACCENT="" STRONG="" SOFT="" GOOD="" WARN="" LINK="" RESET=""
use_colors() {
	[ -t 1 ] && [ "${TERM:-dumb}" != dumb ] || return 0
	IS_LIVE=1
	[ -z "${NO_COLOR:-}" ] || return 0
	# 256 colours, not more: the Terminal of macOS shows no others.
	ACCENT=$'\033[38;5;44m' STRONG=$'\033[1m' SOFT=$'\033[38;5;245m'
	GOOD=$'\033[38;5;78m' WARN=$'\033[38;5;215m' LINK=$'\033[1;4;38;5;44m' RESET=$'\033[0m'
}

terminal_width() {
	local width
	width="$(stty size 2>/dev/null </dev/tty | cut -d' ' -f2)"
	case "$width" in '' | *[!0-9]* | 0) width=80 ;; esac
	[ "$width" -le 100 ] || width=100
	echo "$width"
}

# The characters of a text, also where the system would count its bytes.
length_of() {
	(
		LC_ALL=C
		text="${1//[$'\200'-$'\277']/}"
		echo "${#text}"
	)
}

banner() {
	local colors=(45 44 43 79 115) row=0 line film
	local lines=(
		' ██████ ██ ███   ██ ███████ ██████  ██   ██  █████   ██████  ███████'
		'██      ██ ████  ██ ██      ██   ██ ██   ██ ██   ██ ██       ██     '
		'██      ██ ██ ██ ██ █████   ██████  ███████ ███████ ██   ███ █████  '
		'██      ██ ██  ████ ██      ██      ██   ██ ██   ██ ██    ██ ██     '
		' ██████ ██ ██   ███ ███████ ██      ██   ██ ██   ██  ██████  ███████'
	)
	echo
	if [ "$(terminal_width)" -ge 74 ]; then
		film="$(printf '■ %.0s' {1..34})"
		printf '  %s%s%s\n' "$SOFT" "$film" "$RESET"
		for line in "${lines[@]}"; do
			[ -z "$ACCENT" ] || printf '\033[38;5;%sm' "${colors[$row]}"
			printf '  %s%s\n' "$line" "$RESET"
			row=$((row + 1))
		done
		printf '  %s%s%s\n\n' "$SOFT" "$film" "$RESET"
	fi
}

# wrapped <text> [colour] [indent]: under the title of a question, without cutting words.
wrapped() {
	local color="${2-$SOFT}" indent="${3-         }" room word line="" words
	room=$(($(terminal_width) - ${#indent} - 2))
	IFS=' ' read -r -a words <<<"$1"
	for word in "${words[@]}"; do
		if [ -n "$line" ] && [ $((${#line} + 1 + ${#word})) -gt "$room" ]; then
			printf '%s%s%s%s\n' "$indent" "$color" "$line" "$RESET"
			line=""
		fi
		line="$line${line:+ }$word"
	done
	printf '%s%s%s%s\n' "$indent" "$color" "$line" "$RESET"
}

# question <number> <title>
question() {
	local dots=("● ○ ○" "● ● ○" "● ● ●")
	printf '\n  %s%s%s  %s%s%s\n' "$ACCENT" "${dots[$(($1 - 1))]}" "$RESET" "$STRONG" "$2" "$RESET"
}

# rows <colour> <label> <value>...: aligned lines with a coloured edge.
rows() {
	local color="$1" width=0 length index
	shift
	for ((index = 1; index <= $#; index += 2)); do
		length="$(length_of "${!index}")"
		[ "$length" -le "$width" ] || width="$length"
	done
	while [ $# -gt 1 ]; do
		length=$((width - $(length_of "$1")))
		printf '  %s│%s  %s%s%s%*s  %s\n' "$color" "$RESET" "$SOFT" "$1" "$RESET" "$length" '' "$2"
		shift 2
	done
}

step() { printf '\n  %s►%s %s\n' "$ACCENT" "$RESET" "$(say "$@")"; }
stop() {
	{
		echo
		wrapped "$(say "$@")" "$WARN"
		echo
	} >&2
	exit 1
}

# The port a failed command could not open, if that was the reason.
FAILED_PORT=""
# quietly <label> <command...>: what the command writes only shows when it fails.
quietly() {
	local label="$1" log pid status=0 frame=0 frames='\|/-'
	shift
	# The password of sudo is asked for here, not in the middle of the animation.
	[ "$1" != sudo ] || unlock_sudo || return 1
	log="$(mktemp)"
	"$@" >"$log" 2>&1 </dev/null &
	pid=$!
	while [ "$IS_LIVE" = 1 ] && kill -0 "$pid" 2>/dev/null; do
		printf '\r  %s%s%s %s' "$ACCENT" "${frames:$((frame % 4)):1}" "$RESET" "$label"
		frame=$((frame + 1))
		sleep 0.2
	done
	wait "$pid" || status=$?
	[ "$IS_LIVE" = 0 ] || printf '\r\033[K'
	if [ "$status" = 0 ]; then
		# Without what only mattered while it ran.
		label="${label%%. *}"
		printf '  %s√%s %s\n' "$GOOD" "$RESET" "${label%...}"
	else
		printf '  %s\n' "$label"
		tail -n 15 "$log" >&2
		FAILED_PORT="$(sed -n '/port/s/.*0\.0\.0\.0:\([0-9][0-9]*\).*/\1/p' "$log" | head -n 1)"
	fi
	rm -f "$log"
	return "$status"
}

# ---- Answers -----------------------------------------------------------------

# The script itself arrives on the standard input, so answers come from the terminal.
ask() {
	[ "$HAS_TERMINAL" = 1 ] || stop "$M_NO_TERMINAL"
	printf '%s%s: ' "${2-         }" "$1" >/dev/tty
	IFS= read -r REPLY </dev/tty || stop "$M_CANCELLED"
}
ask_yes() {
	[ "${CINEPHAGE_YES:-}" = 1 ] && return 0
	ask "$1" '  '
	# Yes in each language. The Cyrillic letters are apart from the brackets, which
	# would compare single bytes in a system without UTF-8.
	case "$REPLY" in '' | [yYoOjJsS]* | д* | Д*) return 0 ;; *) return 1 ;; esac
}

name_of() {
	case "$1" in
		qbittorrent) echo "qBittorrent" ;;
		transmission) echo "Transmission" ;;
		deluge) echo "Deluge" ;;
		sabnzbd) echo "SABnzbd" ;;
		nzbget) echo "NZBGet" ;;
		jellyfin) echo "Jellyfin" ;;
		plex) echo "Plex" ;;
		emby) echo "Emby" ;;
		*) echo "$M_NONE_SHORT" ;;
	esac
}
# What to know about an answer before choosing it, under its line in the menu.
note_of() {
	case "$1" in
		one_folder) echo "$M_ONE_FOLDER_HELP" ;;
		separate_folders) echo "$M_SEPARATE_HELP" ;;
		old_keep) echo "$M_OLD_KEEP_HELP" ;;
		old_erase) echo "$M_OLD_ERASE_HELP" ;;
	esac
}
# What a menu says for an answer without a name and a description.
menu_text() {
	case "$1" in
		install) echo "$M_ACTION_INSTALL" ;;
		files) echo "$M_ACTION_FILES" ;;
		folder) echo "$M_ACTION_FOLDER" ;;
		cancel) echo "$M_ACTION_CANCEL" ;;
		one_folder) echo "$M_ONE_FOLDER" ;;
		separate_folders) echo "$M_SEPARATE_FOLDERS" ;;
		old_keep) echo "$M_OLD_KEEP" ;;
		old_erase) echo "$M_OLD_ERASE" ;;
		server_folder) echo "$M_PVE_FOLDER" ;;
		server_disk) echo "$PVE_DISK_TEXT" ;;
		en) echo "English" ;;
		fr) echo "Français" ;;
		de) echo "Deutsch" ;;
		es) echo "Español" ;;
		ru) echo "Русский" ;;
		*) echo "$M_NONE" ;;
	esac
}
describe() {
	case "$1" in
		qbittorrent | transmission | deluge) echo "$M_TORRENTS" ;;
		sabnzbd | nzbget) echo "$M_USENET" ;;
		jellyfin) echo "$M_JELLYFIN" ;;
		plex) echo "$M_PLEX" ;;
		emby) echo "$M_EMBY" ;;
	esac
}

# ---- Who and where -----------------------------------------------------------

# The programs run as the person who installs, so that the files are theirs. A
# plain root login gets the usual first user instead: root should not own media.
detect_user() {
	USER_HOME="$HOME"
	RUN_UID="$(id -u)"
	RUN_GID="$(id -g)"
	if [ "$RUN_UID" = 0 ]; then
		RUN_UID="${SUDO_UID:-1000}"
		RUN_GID="${SUDO_GID:-1000}"
		if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
			USER_HOME="$(getent passwd "$SUDO_USER" 2>/dev/null | cut -d: -f6)"
			USER_HOME="${USER_HOME:-$HOME}"
		fi
	fi
}

# Creates a folder; only a folder made here changes owner.
make_folder() {
	[ -d "$1" ] && return 0
	mkdir -p "$1" 2>/dev/null || return 1
	[ "$(id -u)" != 0 ] || chown "$RUN_UID:$RUN_GID" "$1"
}

FOLDER_PROBLEM=""
# Whether a folder can be used, without creating anything yet.
check_media_folder() {
	local parent="$1"
	FOLDER_PROBLEM="$M_FOLDER_ABSOLUTE"
	case "$1" in /?*) ;; *) return 1 ;; esac
	FOLDER_PROBLEM="$M_FOLDER_DENIED"
	while [ ! -e "$parent" ]; do parent="$(dirname "$parent")"; done
	[ -d "$parent" ] && [ -w "$parent" ]
}

# The folder of docker-compose.yaml and .env: those of something else are not replaced.
check_install_folder() {
	check_media_folder "$1" || return 1
	FOLDER_PROBLEM="$M_FOLDER_HAS_FILES"
	[ ! -e "$1/docker-compose.yaml" ] && [ ! -e "$1/.env" ]
}

# ---- Questions ---------------------------------------------------------------

# ask_folder <check> <default> [what it is for]; the answer lands in CHOICE.
ask_folder() {
	local check="$1" default="$2" prompt
	prompt="$(say "$M_ASK_FOLDER_PROMPT" "$default")"
	[ -z "${3:-}" ] || prompt="$(say "$M_ASK_SEPARATE_PROMPT" "$3" "$default")"
	while :; do
		ask "$prompt"
		CHOICE="${REPLY:-$default}"
		# shellcheck disable=SC2088 # a typed ~ is only text here
		case "$CHOICE" in '~' | '~/'*) CHOICE="$USER_HOME${CHOICE#\~}" ;; esac
		[ "$CHOICE" = / ] || CHOICE="${CHOICE%/}"
		"$check" "$CHOICE" && return
		wrapped "$(say "$M_FOLDER_INVALID" "$FOLDER_PROBLEM")" "$WARN"
	done
}

# The folders kept out of the main one; a path is empty when it is inside.
SEPARATE_NAMES=(movies tv music downloads)
SEPARATE_PATHS=("" "" "" "")
separate_label() {
	case "$1" in
		movies) echo "$M_MOVIES" ;;
		tv) echo "$M_SERIES" ;;
		music) echo "$M_MUSIC" ;;
		*) echo "$M_DOWNLOADS" ;;
	esac
}
wants_separate_folders() {
	[ -n "${CINEPHAGE_MOVIES:-}${CINEPHAGE_TV:-}${CINEPHAGE_MUSIC:-}${CINEPHAGE_DOWNLOADS:-}" ]
}

# Two names for one folder would show each movie as a download, or as a series.
check_separate_folder() {
	local path
	FOLDER_PROBLEM="$M_FOLDER_TWICE"
	for path in "${SEPARATE_PATHS[@]}"; do [ "$path" != "$1" ] || return 1; done
	"$SEPARATE_CHECK" "$1"
}

# ask_separate_folders <check> <folder they are proposed in>
ask_separate_folders() {
	local index name given label
	SEPARATE_CHECK="$1"
	for index in "${!SEPARATE_NAMES[@]}"; do
		name="${SEPARATE_NAMES[$index]}"
		case "$name" in
			movies) given="${CINEPHAGE_MOVIES:-}" ;;
			tv) given="${CINEPHAGE_TV:-}" ;;
			music) given="${CINEPHAGE_MUSIC:-}" ;;
			*) given="${CINEPHAGE_DOWNLOADS:-}" ;;
		esac
		[ -n "$given" ] || [ "${CINEPHAGE_YES:-}" != 1 ] || given="$2/$name"
		if [ -n "$given" ]; then
			CHOICE="${given%/}"
			check_separate_folder "$CHOICE" || stop "$M_FOLDER_INVALID" "$CHOICE: $FOLDER_PROBLEM"
		else
			label="$(separate_label "$name")"
			# Not everyone has music: the question must not look like a duty.
			[ "$name" != music ] || label="$M_ASK_MUSIC"
			ask_folder check_separate_folder "$2/$name" "$label"
		fi
		SEPARATE_PATHS[index]="$CHOICE"
	done
}

ask_media_folder() {
	MEDIA="${CINEPHAGE_MEDIA:-}"
	if [ -n "$MEDIA" ]; then
		check_media_folder "$MEDIA" || stop "$M_FOLDER_INVALID" "$FOLDER_PROBLEM"
		wants_separate_folders || return 0
	fi
	CHOICE=separate_folders
	if ! wants_separate_folders; then
		question 1 "$M_ASK_FOLDER"
		echo
		ask_choice "" "" "" one_folder separate_folders
		echo
	fi
	if [ "$CHOICE" = one_folder ]; then
		wrapped "$M_ASK_FOLDER_HELP"
		echo
		ask_folder check_media_folder "$USER_HOME/cinephage/media"
		MEDIA="$CHOICE"
		return
	fi
	# Still there for what has no folder of its own, such as anime.
	MEDIA="${MEDIA:-$USER_HOME/cinephage/media}"
	ask_separate_folders check_media_folder "$MEDIA"
	local index
	for index in "${!SEPARATE_NAMES[@]}"; do
		[ "${SEPARATE_PATHS[$index]}" != "$MEDIA/${SEPARATE_NAMES[$index]}" ] || SEPARATE_PATHS[index]=""
	done
}

# Creates the folders of the answers. Docker would create the missing ones as root.
make_media_folders() {
	local index path
	make_folder "$MEDIA" && make_folder "$MEDIA/downloads" || return 1
	for index in "${!SEPARATE_NAMES[@]}"; do
		path="${SEPARATE_PATHS[$index]}"
		[ -n "$path" ] || continue
		make_folder "$path" && make_folder "$MEDIA/${SEPARATE_NAMES[$index]}" || return 1
	done
}

# Fills MEDIA_ROWS with what the summary says about the folders.
describe_media() {
	local index path
	MEDIA_ROWS=("$M_SUMMARY_FOLDER" "$MEDIA")
	[ -n "$(printf %s "${SEPARATE_PATHS[@]}")" ] || return 0
	MEDIA_ROWS=()
	for index in "${!SEPARATE_NAMES[@]}"; do
		path="${SEPARATE_PATHS[$index]:-$MEDIA/${SEPARATE_NAMES[$index]}}"
		MEDIA_ROWS+=("$(separate_label "${SEPARATE_NAMES[$index]}")" "$path")
	done
}

# ask_choice <number> <title> <given answer> <ids...>; the answer lands in CHOICE.
# The first one is the recommended one. Without a number there is no title.
ask_choice() {
	local position="$1" heading="$2" given="$3" id note number=0 badge="  $GOOD● $M_RECOMMENDED$RESET"
	shift 3
	# No language is better than another, and nobody is told to erase something.
	case " $* " in *" en "* | " old_erase "*) badge="" ;; esac
	if [ -n "$given" ]; then
		for id in "$@"; do
			[ "$id" = "$given" ] && CHOICE="$id" && return
		done
		stop '%s ? (%s)' "$given" "$*"
	fi
	if [ -n "$position" ]; then
		question "$position" "$heading"
		echo
	fi
	for id in "$@"; do
		number=$((number + 1))
		if [ -z "$(describe "$id")" ]; then
			printf '         %s%s%s  %s%s\n' "$ACCENT" "$number" "$RESET" "$(menu_text "$id")" "$badge"
		else
			printf '         %s%s%s  %s%-13s%s %s%s%s%s\n' "$ACCENT" "$number" "$RESET" \
				"$STRONG" "$(name_of "$id")" "$RESET" "$SOFT" "$(describe "$id")" "$RESET" "$badge"
		fi
		badge=""
		note="$(note_of "$id")"
		[ -z "$note" ] || wrapped "$note" "$SOFT" "            "
	done
	echo
	while :; do
		ask "$(say "$M_ASK_NUMBER" "$#")"
		REPLY="${REPLY:-1}"
		case "$REPLY" in *[!0-9]*) continue ;; esac
		if [ "$REPLY" -ge 1 ] && [ "$REPLY" -le "$#" ]; then
			CHOICE="${!REPLY}"
			return
		fi
	done
}

# ---- Docker ------------------------------------------------------------------

DOCKER=(docker)

# Asks for the password only when sudo needs it.
unlock_sudo() { sudo -p "  $M_ASK_PASSWORD: " -v; }
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }

install_docker() {
	local script status=0
	script="$(mktemp)"
	curl -fsSL https://get.docker.com -o "$script" && sh "$script" || status=1
	rm -f "$script"
	# Some systems install it without starting it.
	! command -v systemctl >/dev/null 2>&1 || as_root systemctl enable --now docker
	return "$status"
}

# As https://docs.docker.com/compose/install/linux/ does it by hand: the name of
# the package is not the same in every system.
install_compose() {
	local folder=/usr/local/lib/docker/cli-plugins machine
	machine="$(uname -m)"
	[ "$machine" != armv7l ] || machine=armv7
	as_root mkdir -p "$folder" &&
		as_root curl -fsSL -o "$folder/docker-compose" \
			"https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$machine" &&
		as_root chmod +x "$folder/docker-compose"
}

prepare_docker() {
	if ! command -v docker >/dev/null 2>&1; then
		printf '\n  %s\n\n' "$M_DOCKER_MISSING"
		[ "$(uname -s)" = Linux ] || stop "$M_DOCKER_MAC"
		ask_yes "$M_DOCKER_ASK" || stop "$M_CANCELLED"
		echo
		[ "$(id -u)" = 0 ] || unlock_sudo || stop "$M_DOCKER_FAILED"
		quietly "$M_DOCKER_INSTALLING" install_docker
		command -v docker >/dev/null 2>&1 || stop "$M_DOCKER_FAILED"
	fi
	if ! docker info >/dev/null 2>&1; then
		[ "$(uname -s)" = Linux ] || stop "$M_DOCKER_STOPPED"
		# Someone outside the docker group needs sudo, and so does starting Docker.
		if [ "$(id -u)" != 0 ]; then
			command -v sudo >/dev/null 2>&1 || stop "$M_DOCKER_STOPPED"
			unlock_sudo || stop "$M_DOCKER_STOPPED"
		fi
		if ! as_root docker info >/dev/null 2>&1; then
			command -v systemctl >/dev/null 2>&1 || stop "$M_DOCKER_STOPPED"
			quietly "$M_DOCKER_STARTING" as_root systemctl start docker || stop "$M_DOCKER_STOPPED"
		fi
		docker info >/dev/null 2>&1 || DOCKER=(sudo docker)
		"${DOCKER[@]}" info >/dev/null 2>&1 || stop "$M_DOCKER_STOPPED"
	fi
	if ! "${DOCKER[@]}" compose version >/dev/null 2>&1; then
		[ "$(uname -s)" = Linux ] || stop "$M_COMPOSE_MISSING"
		echo
		ask_yes "$M_COMPOSE_ASK" || stop "$M_CANCELLED"
		echo
		[ "$(id -u)" = 0 ] || unlock_sudo || stop "$M_COMPOSE_MISSING"
		quietly "$M_COMPOSE_INSTALLING" install_compose
		"${DOCKER[@]}" compose version >/dev/null 2>&1 || stop "$M_COMPOSE_MISSING"
	fi
}

# ---- What the computer already knows -----------------------------------------

time_zone() {
	local zone="${TZ:-}"
	[ -n "$zone" ] || zone="$(cat /etc/timezone 2>/dev/null)"
	[ -n "$zone" ] || zone="$(readlink /etc/localtime 2>/dev/null | sed -n 's#.*zoneinfo/##p')"
	echo "${zone:-UTC}"
}

busy_ports() {
	{
		if command -v ss >/dev/null 2>&1; then
			{ ss -ltnH; ss -lunH; } 2>/dev/null | awk '{ sub(/.*:/, "", $4); print $4 }'
		else
			netstat -an 2>/dev/null | awk '/LISTEN/ { sub(/.*[.:]/, "", $4); print $4 }'
		fi
		# In WSL, Docker Desktop opens the ports in Windows, which also keeps some for itself.
		if command -v netsh.exe >/dev/null 2>&1; then
			netstat.exe -an </dev/null 2>/dev/null | tr -d '\r' |
				awk '$1 == "UDP" || /LISTENING/ { sub(/.*:/, "", $2); print $2 }'
			{
				netsh.exe interface ipv4 show excludedportrange protocol=tcp </dev/null
				netsh.exe interface ipv4 show excludedportrange protocol=udp </dev/null
			} 2>/dev/null | tr -d '\r' | awk '$1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ { print $1 "-" $2 }'
		fi
	} | sort -u | paste -sd, -
}

network_address() {
	if [ "$(uname -s)" = Darwin ]; then
		ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null
	else
		ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p'
	fi
}

# How to read the .env of the install; a container has its own.
SETTINGS=()
setting() { [ ${#SETTINGS[@]} = 0 ] || "${SETTINGS[@]}" 2>/dev/null | sed -n "s/^$1=//p"; }

wait_until_ready() {
	local deadline=$((SECONDS + 300))
	until curl -fsS --max-time 5 "$1/api/health" >/dev/null 2>&1; do
		[ "$SECONDS" -lt "$deadline" ] || return 1
		sleep 1
	done
}

# ---- Install -----------------------------------------------------------------

# The install folder: the given one, the one picked last time, or the usual one.
find_install_folder() {
	local picked
	FOLDER="${CINEPHAGE_DIR:-$USER_HOME/cinephage}"
	[ -z "${CINEPHAGE_DIR:-}" ] || return 0
	picked="$(cat "$USER_HOME/.cinephage-folder" 2>/dev/null)"
	[ -z "$picked" ] || [ ! -f "$picked/docker-compose.yaml" ] || FOLDER="$picked"
}

# So that running the command again finds a folder that is not the usual one.
remember_install_folder() {
	local note="$USER_HOME/.cinephage-folder"
	[ "$FOLDER" != "${CINEPHAGE_DIR:-$USER_HOME/cinephage}" ] || return 0
	echo "$FOLDER" >"$note"
	[ "$(id -u)" != 0 ] || chown "$RUN_UID:$RUN_GID" "$note"
}

# The language of a server says little: many are in English, or in none, whoever
# uses them. So the person says it once, that of the system being the first answer.
LANGUAGE_TO_SAVE=""
choose_language() {
	local language="${CINEPHAGE_LANG:-$(setting CINEPHAGE_LANG)}" id first=en others=()
	if [ -n "$language" ]; then
		load_messages "$language"
		return
	fi
	language="${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}"
	load_messages "$language"
	[ "$HAS_TERMINAL" = 1 ] && [ "${CINEPHAGE_YES:-}" != 1 ] || return 0
	for id in "${LANGUAGE_IDS[@]}"; do
		case "$language" in "$id"*) first="$id" ;; esac
	done
	for id in "${LANGUAGE_IDS[@]}"; do [ "$id" = "$first" ] || others+=("$id"); done
	ask_choice "" "" "" "$first" "${others[@]}"
	LANGUAGE_TO_SAVE="$CHOICE"
	load_messages "$CHOICE"
	echo
}

# For the next time the command runs.
save_language() {
	[ -n "$LANGUAGE_TO_SAVE" ] || return 0
	local lines
	lines="$(printf '\n# The language of the installer.\nCINEPHAGE_LANG=%s' "$LANGUAGE_TO_SAVE")"
	if [ "$IS_PROXMOX" = 1 ]; then
		in_container sh -c 'echo "$1" >>/config/.env' sh "$lines"
	else
		echo "$lines" >>"$FOLDER/.env"
	fi
}

show_files() {
	printf '\n  %s┌  √ %s%s\n  %s│%s\n' "$GOOD" "$M_FILES_DONE" "$RESET" "$GOOD" "$RESET"
	rows "$GOOD" docker-compose.yaml "$FOLDER/docker-compose.yaml" .env "$FOLDER/.env"
	printf '  %s│\n  │%s  %s\n' "$GOOD" "$RESET" "$M_FILES_START"
	local line
	for line in "cd \"$FOLDER\"" "${DOCKER[*]} compose run --rm setup" "${DOCKER[*]} compose up --detach"; do
		printf '  %s│%s  %s%s%s\n' "$GOOD" "$RESET" "$ACCENT" "$line" "$RESET"
	done
	printf '  %s└%s\n\n' "$GOOD" "$RESET"
}

# Shows the answers and asks what to do with them; the answer lands in CHOICE.
ask_action() {
	local place=("$M_SUMMARY_INSTALL" "$FOLDER $SOFT(docker-compose.yaml, .env)$RESET")
	local actions=(install files folder cancel)
	if [ "$IS_PROXMOX" = 1 ]; then
		place=("$M_PVE_CONTAINER" "cinephage $SOFT($STORAGE, 20 GB)$RESET")
		actions=(install cancel)
	fi
	describe_media
	while :; do
		printf '\n  %s┌%s  %s%s%s\n' "$ACCENT" "$RESET" "$STRONG" "$M_SUMMARY" "$RESET"
		rows "$ACCENT" \
			"${MEDIA_ROWS[@]}" \
			"$M_SUMMARY_CLIENT" "$(name_of "$1")" \
			"$M_SUMMARY_SERVER" "$(name_of "$2")" \
			"${place[@]}"
		printf '  %s└%s\n\n' "$ACCENT" "$RESET"
		CHOICE=install
		[ "${CINEPHAGE_YES:-}" != 1 ] || return 0
		ask_choice "" "" "" "${actions[@]}"
		[ "$CHOICE" = folder ] || return 0
		echo
		ask_folder check_install_folder "$FOLDER"
		FOLDER="$CHOICE"
		place[1]="$FOLDER $SOFT(docker-compose.yaml, .env)$RESET"
	done
}

# The code lands in CHOICE, empty for later.
ask_plex_claim() {
	CHOICE=""
	[ "${CINEPHAGE_YES:-}" != 1 ] || return 0
	echo
	wrapped "$M_PLEX_CLAIM"
	ask "$M_PLEX_ASK"
	CHOICE="$REPLY"
}

# show_done <address> <address from the network> <label of the place> <place> <file with the login>
show_done() {
	local links=("$M_DONE_OPEN" "$LINK$1$RESET")
	[ -z "$2" ] || links+=("$M_DONE_NETWORK" "$2")
	links+=("$3" "$4")
	printf '\n  %s┌  √ %s%s\n  %s│%s\n' "$GOOD" "$M_DONE" "$RESET" "$GOOD" "$RESET"
	rows "$GOOD" "${links[@]}"

	# Plex and Emby create their own account; the others got this one.
	local id programs=""
	for id in $CLIENT $SERVER; do
		case "$id" in none | plex | emby) ;; *) programs="$programs${programs:+, }$(name_of "$id")" ;; esac
	done
	if [ -n "$programs" ]; then
		printf '  %s│\n  │%s  %s%s%s\n' "$GOOD" "$RESET" "$STRONG" "$(say "$M_DONE_LOGIN" "$programs")" "$RESET"
		rows "$GOOD" \
			"$M_DONE_USER" "$(setting STACK_USERNAME)" \
			"$M_DONE_PASSWORD" "$(setting STACK_PASSWORD)"
		printf '  %s│%s  %s%s%s\n' "$GOOD" "$RESET" "$SOFT" "$(say "$M_DONE_SAVED" "$5")" "$RESET"
	fi
	printf '  %s└%s\n\n  %s%s%s\n\n' "$GOOD" "$RESET" "$SOFT" "$M_DONE_UPDATE" "$RESET"
}

# ---- Systems with their own way ----------------------------------------------

IS_PROXMOX=0
detect_system() {
	if [ -f /etc/unraid-version ]; then
		stop "$M_UNRAID"
	elif [ -f /etc/synoinfo.conf ]; then
		stop "$M_SYNOLOGY" "https://docs.cinephage.net/getting-started/installation/synology"
	elif command -v pveversion >/dev/null 2>&1 && [ -d /etc/pve/lxc ]; then
		[ "$(id -u)" = 0 ] || stop "$M_PVE_ROOT"
		# Its tools write a page of warnings when the language is not installed there.
		export LC_ALL=C.UTF-8
		IS_PROXMOX=1
	fi
}

# ---- Proxmox -----------------------------------------------------------------
#
# Docker does not belong on a Proxmox server. The same programs go in one
# container of the system (LXC) instead, where Cinephage is built from its
# sources by scripts/install-lxc.sh.

PVE_TAG=cinephage-installer
CONTAINER=""
in_container() { pct exec "$CONTAINER" -- "$@"; }
# Only the answers are there when the install was cut before its end.
read_container_settings() { SETTINGS=(pct exec "$CONTAINER" -- sh -c 'cat /config/.env /config/answers.env 2>/dev/null'); }

find_container() {
	local config
	config="$(grep -lE "^tags:.*$PVE_TAG" /etc/pve/lxc/*.conf 2>/dev/null | head -n 1)"
	[ -n "$config" ] || return 1
	CONTAINER="$(basename "$config" .conf)"
	read_container_settings
	[ "$(pct status "$CONTAINER")" = "status: running" ] || pct start "$CONTAINER" >/dev/null 2>&1
}

# best_storage <content>: the active storage for it with the most room, and that room in GB.
best_storage() {
	pvesm status --content "$1" 2>/dev/null |
		awk '$3 == "active" && $6 > room { name = $1; room = $6 } END { if (name) print name, int(room / 1048576) }'
}

# The disk for data, where the server has one beside the disk of the system.
data_folder() {
	df -PTk 2>/dev/null | awk '
		$2 ~ /^(ext[234]|xfs|btrfs|zfs|nfs4?|cifs|fuse\..*)$/ &&
		$7 !~ /^\/($|boot|dev|etc|rpool|run|var)/ && $5 > room { folder = $7; room = $5 }
		END { if (folder) print folder }'
}

# On top of the usual checks: the owner of this folder may change.
check_server_folder() {
	check_media_folder "$1" || return 1
	FOLDER_PROBLEM="$M_PVE_SYSTEM_FOLDER"
	case "$1" in
		/ | /bin* | /boot* | /dev* | /etc* | /home | /lib* | /media | /mnt | /mnt/pve | /opt | /proc* | \
			/root | /rpool | /run* | /sbin* | /srv | /sys* | /tmp* | /usr* | /var | /var/lib) return 1 ;;
	esac
	FOLDER_PROBLEM="$M_PVE_COMMA"
	case "$1" in *,*) return 1 ;; esac
	prepare_owner "$1"
}

# Decides who the programs run as, so that they can write in the folders. The
# users of a container are other users for the server: 1000 inside is 101000
# outside. A folder may also belong to a user of the server, who is then let in
# the container under the same number.
MAPPED_USER="" MAPPED_GROUP="" OWNER="" GIVEN_FOLDERS=()
prepare_owner() {
	local user group mode run_user=1000 run_group=1000 mapped_user="" mapped_group=""
	[ -e "$1" ] || { GIVEN_FOLDERS+=("$1"); return 0; }
	read -r user group mode <<<"$(stat -c '%u %g %A' "$1")"

	if [ "$user" = 0 ] && { [ "$group" = 0 ] || [ "${mode:5:1}" != w ]; }; then
		if [ -n "$(find "$1" -mindepth 1 -maxdepth 1 -not -name lost+found 2>/dev/null | head -n 1)" ]; then
			# Not without a person: this touches every file they have there.
			FOLDER_PROBLEM="$M_FOLDER_DENIED"
			[ "${CINEPHAGE_YES:-}" != 1 ] || return 1
			ask_yes "$M_PVE_OWNER" || return 1
		fi
		GIVEN_FOLDERS+=("$1")
		return 0
	fi
	if [ "$user" -ge 100000 ] && [ "$user" -lt 165536 ]; then
		run_user=$((user - 100000))
	elif [ "$user" != 0 ]; then
		run_user="$user" mapped_user="$user"
	fi
	if [ "$group" -ge 100000 ] && [ "$group" -lt 165536 ]; then
		run_group=$((group - 100000))
	elif [ "$group" != 0 ]; then
		run_group="$group" mapped_group="$group"
	fi
	# Users of a directory (LDAP) can have numbers no container has.
	FOLDER_PROBLEM="$M_FOLDER_DENIED"
	[ "$run_user" -lt 65536 ] && [ "$run_group" -lt 65536 ] || return 1
	FOLDER_PROBLEM="$M_PVE_MIXED_OWNERS"
	[ -z "$OWNER" ] || [ "$OWNER" = "$user:$group" ] || return 1
	OWNER="$user:$group"
	RUN_UID="$run_user" RUN_GID="$run_group" MAPPED_USER="$mapped_user" MAPPED_GROUP="$mapped_group"
}

# Fills MEDIA with a folder of the server, or with "storage:size" for a new disk,
# or leaves it empty for separate folders.
ask_proxmox_media() {
	local storage room folder size
	RUN_UID=1000 RUN_GID=1000 MEDIA=""
	read -r storage room <<<"$(best_storage rootdir)"
	[ -n "$storage" ] || stop "$M_PVE_NO_STORAGE"
	STORAGE="$storage"
	if [ -n "${CINEPHAGE_MEDIA:-}" ]; then
		MEDIA="$CINEPHAGE_MEDIA"
		[[ "$MEDIA" =~ ^[A-Za-z][A-Za-z0-9_.-]*:[0-9]+$ ]] || check_server_folder "$MEDIA" ||
			stop "$M_FOLDER_INVALID" "$FOLDER_PROBLEM"
		wants_separate_folders || return 0
	fi
	folder="$(data_folder)"
	folder="${folder:-/srv/cinephage}${folder:+/media}"
	if wants_separate_folders; then
		ask_separate_folders check_server_folder "$folder"
		return
	fi

	question 1 "$M_ASK_FOLDER"
	wrapped "$M_ASK_FOLDER_HELP"
	echo
	# Room for the container itself, and some to spare.
	room=$(((room - 25) * 9 / 10))
	PVE_DISK_TEXT="$(say "$M_PVE_DISK" "$storage" "$room")"
	if [ "$room" -lt 10 ]; then
		ask_choice "" "" "" server_folder separate_folders
	elif [ "$folder" != /srv/cinephage ]; then
		ask_choice "" "" "" server_folder server_disk separate_folders
	else
		ask_choice "" "" "" server_disk server_folder separate_folders
	fi
	echo
	if [ "$CHOICE" = server_folder ]; then
		ask_folder check_server_folder "$folder"
		MEDIA="$CHOICE"
		return
	elif [ "$CHOICE" = separate_folders ]; then
		ask_separate_folders check_server_folder "$folder"
		return
	fi
	while :; do
		ask "$(say "$M_PVE_DISK_SIZE" "$room")"
		size="${REPLY:-$room}"
		case "$size" in *[!0-9]*) continue ;; esac
		[ "$size" -lt 1 ] || [ "$size" -gt "$room" ] || break
	done
	MEDIA="$storage:$size"
}

# The newest Debian 13 of Proxmox, downloaded where templates are kept.
prepare_template() {
	local storage name
	read -r storage _ <<<"$(best_storage vztmpl)"
	[ -n "$storage" ] || return 1
	pveam update >/dev/null || true
	# The list has the templates of every processor.
	name="$(pveam available --section system | awk -v end="_$(dpkg --print-architecture).tar" \
		'$2 ~ /^debian-13-standard/ && index($2, end) { print $2 }' | sort -V | tail -n 1)"
	[ -n "$name" ] || { echo "No Debian 13 template. Proxmox VE 8.4 or newer is needed."; return 1; }
	[[ "$(pveam list "$storage")" == *"$name"* ]] || pveam download "$storage" "$name" || return 1
	TEMPLATE="$storage:vztmpl/$name"
	echo "$TEMPLATE" >"$WORK/template"
}

# Lets one number through as itself, between those that are shifted.
map_id() { # <u or g> <number> <file that allows it>
	if [ -z "$2" ]; then
		echo "lxc.idmap: $1 0 100000 65536"
		return
	fi
	grep -qxF "root:$2:1" "$3" || echo "root:$2:1" >>"$3"
	echo "lxc.idmap: $1 0 100000 $2"
	echo "lxc.idmap: $1 $2 $2 1"
	echo "lxc.idmap: $1 $(($2 + 1)) $((100001 + $2)) $((65535 - $2))"
}

# Adds a folder of the server to MOUNTS, with the disks mounted inside it: those
# do not follow by themselves.
MOUNTS=()
mount_folder() { # <folder of the server> <folder in the container>
	local sub
	MOUNTS+=("--mp$((${#MOUNTS[@]} / 2))" "$1,mp=$2")
	while IFS= read -r sub; do
		MOUNTS+=("--mp$((${#MOUNTS[@]} / 2))" "$sub,mp=$2${sub#"$1"}")
	done < <(findmnt -rno TARGET | sed 's/\\x20/ /g' | awk -v top="$1/" 'index($0, top) == 1')
}

prepare_mounts() {
	local index path
	# The number the programs have outside of the container.
	for path in ${GIVEN_FOLDERS[@]+"${GIVEN_FOLDERS[@]}"}; do
		mkdir -p "$path" &&
			chown -R "${MAPPED_USER:-$((100000 + RUN_UID))}:${MAPPED_GROUP:-$((100000 + RUN_GID))}" "$path" || return 1
	done
	case "$MEDIA" in
		'') ;;
		/*) mount_folder "$MEDIA" /data ;;
		*) MOUNTS+=(--mp0 "$MEDIA,mp=/data") ;;
	esac
	for index in "${!SEPARATE_NAMES[@]}"; do
		path="${SEPARATE_PATHS[$index]}"
		[ -z "$path" ] || mount_folder "$path" "/data/${SEPARATE_NAMES[$index]}"
	done
}

create_container() {
	local id bridge cores options
	id="$(pvesh get /cluster/nextid)" || return 1
	bridge="$(ip -4 route show default | sed -n 's/.* dev \(vmbr[^ ]*\).*/\1/p' | head -n 1)"
	cores="$(nproc)"
	[ "$cores" -le 4 ] || cores=4
	prepare_mounts || return 1

	options=(
		--hostname cinephage --tags "$PVE_TAG" --unprivileged 1 --features nesting=1 --onboot 1
		--cores "$cores" --memory 4096 --swap 2048 --rootfs "$STORAGE:20" --timezone host
		--net0 "name=eth0,bridge=${bridge:-vmbr0},ip=dhcp" "${MOUNTS[@]}"
	)
	echo "$id" >"$WORK/id"
	pct create "$id" "$(cat "$WORK/template")" "${options[@]}" || return 1
	touch "$WORK/created"
	if [ -n "$MAPPED_USER$MAPPED_GROUP" ]; then
		{
			map_id u "$MAPPED_USER" /etc/subuid
			map_id g "$MAPPED_GROUP" /etc/subgid
		} >>"/etc/pve/lxc/$id.conf"
	fi
	pct start "$id" || return 1
	CONTAINER="$id"
	in_container mkdir -p /config || return 1
	in_container sh -c 'umask 077; cat >/config/answers.env' <<-ANSWERS
		TZ=$(time_zone)
		PUID=$RUN_UID
		PGID=$RUN_GID
		STACK_CLIENT=$1
		STACK_SERVER=$2
	ANSWERS
}

make_container() { prepare_template && create_container "$@"; }

# Removes a container that is not complete, also after Ctrl+C: nothing of the
# user is in it, and a folder of the server given to it stays.
discard_container() {
	local id
	[ -f "$WORK/creating" ] || return 0
	# It goes on in the background after Ctrl+C.
	wait
	[ -f "$WORK/created" ] || return 0
	id="$(cat "$WORK/id")"
	pct stop "$id" >/dev/null 2>&1
	pct destroy "$id" --purge >/dev/null 2>&1
}

wait_for_network() {
	local deadline=$((SECONDS + 60))
	until in_container getent hosts deb.debian.org; do
		[ "$SECONDS" -lt "$deadline" ] || return 1
		sleep 1
	done
}

# Puts the sources of the newest version in the container, unless it has them.
send_sources() {
	local source="${CINEPHAGE_SOURCE:-}" version file="$WORK/sources.tar.gz"
	if [ -z "$source" ]; then
		version="$(curl -fsSL --retry 3 https://api.github.com/repos/Cinephage/Cinephage/releases/latest |
			sed -n 's/^ *"tag_name": *"\([^"]*\)".*/\1/p')"
		[ -n "$version" ] || return 1
		source="https://github.com/Cinephage/Cinephage/archive/refs/tags/$version.tar.gz"
	elif [ -f "$source" ]; then
		version="local-$(sha256sum "$source" | cut -c 1-12)"
	else
		version="$source"
	fi
	[ "$(in_container cat /opt/cinephage/version.env 2>/dev/null)" != "APP_VERSION=$version" ] || return 0
	[ "$(in_container cat /opt/cinephage.new/version.env 2>/dev/null)" != "APP_VERSION=$version" ] || return 0
	if [ -f "$source" ]; then
		file="$source"
	else
		curl -fsSL --retry 3 "$source" -o "$file" || return 1
	fi
	pct push "$CONTAINER" "$file" /root/sources.tar.gz &&
		in_container sh -c 'rm -rf /opt/cinephage.new && mkdir /opt/cinephage.new &&
			tar -xzf /root/sources.tar.gz -C /opt/cinephage.new --strip-components=1 --no-same-owner &&
			rm /root/sources.tar.gz && echo "APP_VERSION=$1" >/opt/cinephage.new/version.env' sh "$version"
}

# From the new sources when there are some, otherwise from the installed ones.
container_step() {
	in_container sh -c 'folder=/opt/cinephage.new; [ -d "$folder" ] || folder=/opt/cinephage
		exec bash "$folder/scripts/install-lxc.sh" "$@"' sh "$@"
}

install_on_proxmox() { # <is new> <client> <server>
	local claim="" address port
	WORK="$(mktemp -d)"
	trap 'discard_container; rm -rf "$WORK"' EXIT
	echo
	if [ "$1" = 1 ]; then
		touch "$WORK/creating"
		quietly "$M_PVE_CREATING" make_container "$2" "$3" || stop "$M_STEP_FAILED"
		rm "$WORK/creating"
		CONTAINER="$(cat "$WORK/id")"
		read_container_settings
	fi
	wait_for_network >/dev/null 2>&1 || stop "$M_PVE_NO_NETWORK" "$CONTAINER"
	quietly "$M_PVE_SOURCES" send_sources || stop "$M_STEP_FAILED"
	quietly "$M_PVE_SYSTEM" container_step system || stop "$M_STEP_FAILED"
	quietly "$M_PVE_PROGRAMS" container_step programs || stop "$M_STEP_FAILED"
	quietly "$M_PVE_BUILDING" container_step build || stop "$M_STEP_FAILED"
	if [ "$1" = 1 ] && [ "$3" = plex ]; then
		ask_plex_claim
		claim="$CHOICE"
	fi
	quietly "$M_CONFIGURING" container_step start "$claim" || stop "$M_STEP_FAILED"

	save_language
	port="$(setting CINEPHAGE_PORT)"
	address="$(in_container ip -4 -o address show dev eth0 | sed -n 's/.* inet \([0-9.]*\).*/\1/p' | head -n 1)"
	address="http://$address:$port"
	quietly "$M_WAITING" wait_until_ready "$address" || stop "$M_NOT_READY" "$address"
	show_done "$address" "" "$M_PVE_CONTAINER" "$CONTAINER (cinephage)" "/config/.env"
}

# ---- What an earlier install left --------------------------------------------

# Fills OLD_SETTINGS with where Cinephage kept its settings, or with "containers"
# when only these are left.
find_old_settings() {
	OLD_SETTINGS=""
	if [ "$KEPT_IN" = volumes ]; then
		[ -z "$(old_volumes cinephage)" ] || OLD_SETTINGS=cinephage_cinephage-config
	elif [ -d "$FOLDER/config/cinephage" ]; then
		OLD_SETTINGS="$FOLDER/config/cinephage"
	elif [ -n "$(old_containers)" ]; then
		OLD_SETTINGS=containers
	fi
}
old_volumes() { # <program>...
	local id
	for id in "$@"; do
		"${DOCKER[@]}" volume ls --quiet --filter "name=^cinephage_$id-config\$"
	done
}
# Only those that use these settings, or that were started from this folder.
old_containers() {
	local volume
	if [ "$KEPT_IN" = volumes ]; then
		for volume in $(old_volumes cinephage "${CLIENT_IDS[@]}" "${SERVER_IDS[@]}"); do
			"${DOCKER[@]}" ps --all --quiet --filter "volume=$volume"
		done | sort -u
	else
		"${DOCKER[@]}" ps --all --quiet --filter "label=com.docker.compose.project.working_dir=$FOLDER"
	fi
}

erase_old_settings() { # <image>
	local ids id folders=()
	ids="$(old_containers)"
	# shellcheck disable=SC2086 # one word for each container
	[ -z "$ids" ] || "${DOCKER[@]}" rm --force $ids || return 1
	if [ "$KEPT_IN" = volumes ]; then
		ids="$(old_volumes cinephage "${CLIENT_IDS[@]}" "${SERVER_IDS[@]}")"
		# shellcheck disable=SC2086
		"${DOCKER[@]}" volume rm $ids
	elif [ -d "$FOLDER/config" ]; then
		for id in cinephage "${CLIENT_IDS[@]}" "${SERVER_IDS[@]}"; do folders+=("/config/$id"); done
		# Some of these files belong to root.
		"${DOCKER[@]}" run --rm --entrypoint rm --volume "$FOLDER/config:/config" "$1" -rf "${folders[@]}"
	fi
}

# When the install folder is gone but not the settings, a new install would show a
# password the programs do not know. Succeeds when the earlier install is back.
resume_old_install() { # <image>
	command -v docker >/dev/null 2>&1 || [ -d "$FOLDER/config/cinephage" ] || return 1
	prepare_docker
	find_old_settings
	[ -n "$OLD_SETTINGS" ] || return 1
	local answers=(old_keep old_erase cancel)
	[ "$OLD_SETTINGS" != containers ] || answers=(old_erase cancel)
	echo
	wrapped "$M_OLD_FOUND" "$WARN"
	echo
	CHOICE="${answers[0]}"
	if [ "${CINEPHAGE_YES:-}" != 1 ]; then
		while :; do
			ask_choice "" "" "" "${answers[@]}"
			[ "$CHOICE" = old_erase ] || break
			echo
			ask "$M_OLD_SURE"
			case "$REPLY" in [yYoOjJsS]* | д* | Д*) break ;; esac
			echo
		done
	elif [ "$CHOICE" = old_erase ]; then
		CHOICE=cancel
	fi
	echo
	case "$CHOICE" in
		cancel) stop "$M_CANCELLED" ;;
		old_erase)
			quietly "$M_OLD_ERASING" erase_old_settings "$1" || stop "$M_STEP_FAILED"
			return 1
			;;
	esac
	make_folder "$FOLDER" || stop "$M_FOLDER_INVALID" "$FOLDER"
	quietly "$M_PREPARING" "${DOCKER[@]}" run --rm --entrypoint node --volume "$OLD_SETTINGS:/old:ro" \
		--volume "$FOLDER:/out" "$1" scripts/install-stack.js restore --puid "$RUN_UID" --pgid "$RUN_GID" ||
		stop "$M_STEP_FAILED"
	SETTINGS=(cat "$FOLDER/.env")
}

# The programs of an install made earlier, which can have been edited since.
installed_among() {
	local id
	for id in "$@"; do
		! grep -q "^  $id:" "$FOLDER/docker-compose.yaml" || echo "$id"
	done
}

CLIENT="" SERVER=""
main() {
	use_colors
	detect_user
	HAS_TERMINAL=0
	(: </dev/tty) 2>/dev/null && HAS_TERMINAL=1
	find_install_folder
	local image="${CINEPHAGE_IMAGE:-ghcr.io/cinephage/cinephage:latest}"
	local is_new=1 action=install
	# Docker Desktop on a Mac handles databases badly in a shared folder.
	KEPT_IN=folders
	[ "$(uname -s)" = Linux ] || KEPT_IN=volumes
	if [ -f "$FOLDER/docker-compose.yaml" ] && [ -f "$FOLDER/.env" ]; then
		is_new=0
		SETTINGS=(cat "$FOLDER/.env")
	elif [ -d /etc/pve/lxc ] && find_container; then
		is_new=0
	fi

	banner
	choose_language
	detect_system
	printf '  %s%s%s\n' "$STRONG" "$M_WELCOME" "$RESET"
	if [ "$IS_PROXMOX" = 0 ]; then
		# Someone's own compose file is not ours to start or to replace.
		[ ! -f "$FOLDER/docker-compose.yaml" ] || grep -q '^  setup:' "$FOLDER/docker-compose.yaml" ||
			stop "$M_OTHER_INSTALL"
		[ "$is_new" = 0 ] || ! resume_old_install "$image" || is_new=0
	fi
	if [ "$is_new" = 1 ]; then
		printf '  %s%s%s\n' "$SOFT" "$M_WELCOME_TEXT" "$RESET"
		if [ "$IS_PROXMOX" = 1 ]; then
			local other
			other="$(pct list | awk '$NF == "cinephage" { print $1; exit }')"
			[ -z "$other" ] || stop "$M_PVE_OTHER" "$other"
			printf '  %s%s%s\n' "$SOFT" "$M_PVE_TEXT" "$RESET"
			ask_proxmox_media
		else
			ask_media_folder
		fi
		ask_choice 2 "$M_ASK_CLIENT" "${CINEPHAGE_CLIENT:-}" "${CLIENT_IDS[@]}"
		CLIENT="$CHOICE"
		ask_choice 3 "$M_ASK_SERVER" "${CINEPHAGE_SERVER:-}" "${SERVER_IDS[@]}"
		SERVER="$CHOICE"

		ask_action "$CLIENT" "$SERVER"
		action="$CHOICE"
		[ "$action" != cancel ] || stop "$M_CANCELLED"
		if [ "$IS_PROXMOX" = 0 ] && ! make_media_folders; then
			stop "$M_FOLDER_INVALID" "$M_FOLDER_DENIED"
		fi
	elif [ "$IS_PROXMOX" = 1 ]; then
		step "$M_UPDATING" "LXC $CONTAINER"
		CLIENT="$(setting STACK_CLIENT)" SERVER="$(setting STACK_SERVER)"
	else
		save_language
		step "$M_UPDATING" "$FOLDER"
	fi

	if [ "$IS_PROXMOX" = 1 ]; then
		install_on_proxmox "$is_new" "$CLIENT" "$SERVER"
		return
	fi
	prepare_docker

	if [ "$is_new" = 1 ]; then
		[ "$action" = files ] || [ -z "$("${DOCKER[@]}" ps --all --quiet --filter 'name=^/?cinephage$')" ] ||
			stop "$M_OTHER_INSTALL"
		echo
		make_folder "$FOLDER" || stop "$M_FOLDER_INVALID" "$FOLDER"
		quietly "$M_PREPARING" "${DOCKER[@]}" run --rm --entrypoint node --user "$RUN_UID:$RUN_GID" \
			--volume "$FOLDER:/out" "$image" \
			scripts/install-stack.js generate --media "$MEDIA" \
			--movies "${SEPARATE_PATHS[0]}" --tv "${SEPARATE_PATHS[1]}" \
			--music "${SEPARATE_PATHS[2]}" --downloads "${SEPARATE_PATHS[3]}" --client "$CLIENT" --server "$SERVER" \
			--timezone "$(time_zone)" --busy "$(busy_ports)" --puid "$RUN_UID" --pgid "$RUN_GID" \
			--storage "$KEPT_IN" --image "$image" || stop "$M_STEP_FAILED"
		SETTINGS=(cat "$FOLDER/.env")
		remember_install_folder
		save_language
		if [ "$action" = files ]; then
			show_files
			return
		fi
	fi

	step "$M_DOWNLOADING"
	# A program that cannot be updated now still starts in its current version.
	COMPOSE=("${DOCKER[@]}" compose --project-directory "$FOLDER" --file "$FOLDER/docker-compose.yaml")
	"${COMPOSE[@]}" pull --ignore-pull-failures
	echo
	quietly "$M_CONFIGURING" "${COMPOSE[@]}" --profile setup run --rm setup || stop "$M_STEP_FAILED"

	local claim=""
	if [ "$is_new" = 1 ] && [ "$SERVER" = plex ]; then
		ask_plex_claim
		claim="$CHOICE"
	fi
	# sudo hands no variable over by itself.
	if [ "${DOCKER[0]}" = sudo ]; then
		COMPOSE=(sudo env "PLEX_CLAIM=$claim" "${COMPOSE[@]:1}")
	else
		export PLEX_CLAIM="$claim"
	fi
	if ! quietly "$M_STARTING" "${COMPOSE[@]}" up --detach --remove-orphans; then
		[ -z "$FAILED_PORT" ] || stop "$M_PORT_BUSY" "$FAILED_PORT"
		stop "$M_STEP_FAILED"
	fi

	local port address network
	port="$(setting CINEPHAGE_PORT)"
	address="http://localhost:$port"
	quietly "$M_WAITING" wait_until_ready "$address" || stop "$M_NOT_READY" "$address"

	network="$(network_address)"
	CLIENT="$(installed_among "${CLIENT_IDS[@]}")" SERVER="$(installed_among "${SERVER_IDS[@]}")"
	show_done "$address" "${network:+http://$network:$port}" "$M_SUMMARY_INSTALL" "$FOLDER" "$FOLDER/.env"
}

# Last line, so that a download cut in the middle runs nothing.
main "$@"
