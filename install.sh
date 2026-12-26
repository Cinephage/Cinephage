#!/usr/bin/env bash
#
# Installs Cinephage and, if wanted, a download client and a media server, on
# Linux and macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/Cinephage/Cinephage/main/install.sh | bash
#
# Running it again updates what it installed. It must keep working in the bash
# 3.2 of macOS.
#
# An answer given in the environment is not asked for: CINEPHAGE_MEDIA,
# CINEPHAGE_CLIENT, CINEPHAGE_SERVER, and CINEPHAGE_YES=1 to skip the summary.
# CINEPHAGE_DIR and CINEPHAGE_IMAGE change the install folder and the image, and
# CINEPHAGE_LANG the language (en, fr, de, es, ru), otherwise that of the system,
# and asked for when the system has none.

set -uo pipefail

CLIENT_IDS=(qbittorrent transmission deluge sabnzbd nzbget none)
SERVER_IDS=(jellyfin plex emby none)

# load_messages <language>
load_messages() {
	case "$1" in
		fr*)
			M_WELCOME="Installation de Cinephage"
			M_WELCOME_TEXT="Trois questions, puis tout s'installe tout seul."
			M_ASK_FOLDER="Où ranger les films et les séries ?"
			M_ASK_FOLDER_HELP="Un seul dossier principal : les films, les séries et les téléchargements y auront chacun leur sous-dossier. Si vous avez déjà /srv/media/movies et /srv/media/tv, choisissez /srv/media."
			M_ASK_FOLDER_PROMPT="Dossier (Entrée pour %s)"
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
			;;
		de*)
			M_WELCOME="Cinephage-Installation"
			M_WELCOME_TEXT="Drei Fragen, dann installiert sich alles von selbst."
			M_ASK_FOLDER="Wo sollen Filme und Serien gespeichert werden?"
			M_ASK_FOLDER_HELP="Ein einziger Hauptordner: Filme, Serien und Downloads bekommen darin je einen Unterordner. Wenn Sie schon /srv/media/movies und /srv/media/tv haben, wählen Sie /srv/media."
			M_ASK_FOLDER_PROMPT="Ordner (Enter für %s)"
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
			;;
		es*)
			M_WELCOME="Instalación de Cinephage"
			M_WELCOME_TEXT="Tres preguntas y todo se instala solo."
			M_ASK_FOLDER="¿Dónde guardar las películas y las series?"
			M_ASK_FOLDER_HELP="Una sola carpeta principal: las películas, las series y las descargas tendrán cada una su subcarpeta. Si ya tiene /srv/media/movies y /srv/media/tv, elija /srv/media."
			M_ASK_FOLDER_PROMPT="Carpeta (Intro para %s)"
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
			;;
		ru*)
			M_WELCOME="Установка Cinephage"
			M_WELCOME_TEXT="Три вопроса, и всё установится само."
			M_ASK_FOLDER="Где хранить фильмы и сериалы?"
			M_ASK_FOLDER_HELP="Одна главная папка: для фильмов, сериалов и загрузок в ней будут отдельные папки. Если у вас уже есть /srv/media/movies и /srv/media/tv, выберите /srv/media."
			M_ASK_FOLDER_PROMPT="Папка (Enter — %s)"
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
			;;
		*)
			M_WELCOME="Cinephage installer"
			M_WELCOME_TEXT="Three questions, then everything installs by itself."
			M_ASK_FOLDER="Where should movies and series be kept?"
			M_ASK_FOLDER_HELP="One main folder, with movies, series and downloads each in a folder inside it. If you already have /srv/media/movies and /srv/media/tv, choose /srv/media."
			M_ASK_FOLDER_PROMPT="Folder (Enter for %s)"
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

# wrapped <text> [colour]: under the title of a question, without cutting words.
wrapped() {
	local color="${2-$SOFT}" room word line="" words
	room=$(($(terminal_width) - 11))
	IFS=' ' read -r -a words <<<"$1"
	for word in "${words[@]}"; do
		if [ -n "$line" ] && [ $((${#line} + 1 + ${#word})) -gt "$room" ]; then
			printf '         %s%s%s\n' "$color" "$line" "$RESET"
			line=""
		fi
		line="$line${line:+ }$word"
	done
	printf '         %s%s%s\n' "$color" "$line" "$RESET"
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
# What a menu says for an answer without a name and a description.
menu_text() {
	case "$1" in
		install) echo "$M_ACTION_INSTALL" ;;
		files) echo "$M_ACTION_FILES" ;;
		folder) echo "$M_ACTION_FOLDER" ;;
		cancel) echo "$M_ACTION_CANCEL" ;;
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

# ask_folder <check> <default>; the answer lands in CHOICE.
ask_folder() {
	local check="$1" default="$2"
	while :; do
		ask "$(say "$M_ASK_FOLDER_PROMPT" "$default")"
		CHOICE="${REPLY:-$default}"
		# shellcheck disable=SC2088 # a typed ~ is only text here
		case "$CHOICE" in '~' | '~/'*) CHOICE="$USER_HOME${CHOICE#\~}" ;; esac
		[ "$CHOICE" = / ] || CHOICE="${CHOICE%/}"
		"$check" "$CHOICE" && return
		wrapped "$(say "$M_FOLDER_INVALID" "$FOLDER_PROBLEM")" "$WARN"
	done
}

ask_media_folder() {
	if [ -n "${CINEPHAGE_MEDIA:-}" ]; then
		MEDIA="$CINEPHAGE_MEDIA"
		check_media_folder "$MEDIA" || stop "$M_FOLDER_INVALID" "$FOLDER_PROBLEM"
		return
	fi
	question 1 "$M_ASK_FOLDER"
	wrapped "$M_ASK_FOLDER_HELP"
	echo
	ask_folder check_media_folder "$USER_HOME/cinephage/media"
	MEDIA="$CHOICE"
}

# ask_choice <number> <title> <given answer> <ids...>; the answer lands in CHOICE.
# The first one is the recommended one. Without a number there is no title.
ask_choice() {
	local position="$1" heading="$2" given="$3" id number=0 badge="  $GOOD● $M_RECOMMENDED$RESET"
	shift 3
	# No language is better than another.
	[ "$1" != en ] || badge=""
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
	if command -v ss >/dev/null 2>&1; then
		{ ss -ltnH; ss -lunH; } 2>/dev/null | awk '{ sub(/.*:/, "", $4); print $4 }'
	else
		netstat -an 2>/dev/null | awk '/LISTEN/ { sub(/.*[.:]/, "", $4); print $4 }'
	fi | sort -un | paste -sd, -
}

network_address() {
	if [ "$(uname -s)" = Darwin ]; then
		ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null
	else
		ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p'
	fi
}

setting() { sed -n "s/^$1=//p" "$FOLDER/.env" 2>/dev/null; }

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

# Many servers have no language, only the neutral "C": then the person says it once.
LANGUAGE_TO_SAVE=""
choose_language() {
	local language="${CINEPHAGE_LANG:-${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}}"
	case "$language" in
		'' | C | C.* | POSIX) language="$(setting CINEPHAGE_LANG)" ;;
	esac
	load_messages "$language"
	if [ -z "$language" ] && [ "$HAS_TERMINAL" = 1 ] && [ "${CINEPHAGE_YES:-}" != 1 ]; then
		ask_choice "" "" "" en fr de es ru
		LANGUAGE_TO_SAVE="$CHOICE"
		load_messages "$CHOICE"
		echo
	fi
}

# For the next time the command runs.
save_language() {
	[ -n "$LANGUAGE_TO_SAVE" ] || return 0
	printf '\n# The language of the installer.\nCINEPHAGE_LANG=%s\n' "$LANGUAGE_TO_SAVE" >>"$FOLDER/.env"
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
	while :; do
		printf '\n  %s┌%s  %s%s%s\n' "$ACCENT" "$RESET" "$STRONG" "$M_SUMMARY" "$RESET"
		rows "$ACCENT" \
			"$M_SUMMARY_FOLDER" "$MEDIA" \
			"$M_SUMMARY_CLIENT" "$(name_of "$1")" \
			"$M_SUMMARY_SERVER" "$(name_of "$2")" \
			"$M_SUMMARY_INSTALL" "$FOLDER $SOFT(docker-compose.yaml, .env)$RESET"
		printf '  %s└%s\n\n' "$ACCENT" "$RESET"
		CHOICE=install
		[ "${CINEPHAGE_YES:-}" != 1 ] || return 0
		ask_choice "" "" "" install files folder cancel
		[ "$CHOICE" = folder ] || return 0
		echo
		ask_folder check_install_folder "$FOLDER"
		FOLDER="$CHOICE"
	done
}

main() {
	use_colors
	detect_user
	HAS_TERMINAL=0
	(: </dev/tty) 2>/dev/null && HAS_TERMINAL=1
	find_install_folder
	local image="${CINEPHAGE_IMAGE:-ghcr.io/cinephage/cinephage:latest}"
	local is_new=1 action=install client server
	[ ! -f "$FOLDER/docker-compose.yaml" ] || is_new=0

	banner
	choose_language
	printf '  %s%s%s\n' "$STRONG" "$M_WELCOME" "$RESET"
	if [ "$is_new" = 1 ]; then
		printf '  %s%s%s\n' "$SOFT" "$M_WELCOME_TEXT" "$RESET"
		ask_media_folder
		ask_choice 2 "$M_ASK_CLIENT" "${CINEPHAGE_CLIENT:-}" "${CLIENT_IDS[@]}"
		client="$CHOICE"
		ask_choice 3 "$M_ASK_SERVER" "${CINEPHAGE_SERVER:-}" "${SERVER_IDS[@]}"
		server="$CHOICE"

		ask_action "$client" "$server"
		action="$CHOICE"
		[ "$action" != cancel ] || stop "$M_CANCELLED"
		if ! { make_folder "$MEDIA" && make_folder "$MEDIA/downloads"; }; then
			stop "$M_FOLDER_INVALID" "$M_FOLDER_DENIED"
		fi
	else
		save_language
		step "$M_UPDATING" "$FOLDER"
	fi

	prepare_docker

	if [ "$is_new" = 1 ]; then
		[ "$action" = files ] || [ -z "$("${DOCKER[@]}" ps --all --quiet --filter 'name=^/?cinephage$')" ] ||
			stop "$M_OTHER_INSTALL"
		echo
		make_folder "$FOLDER" || stop "$M_FOLDER_INVALID" "$FOLDER"
		# Docker Desktop on a Mac handles databases badly in a shared folder.
		local storage=folders
		[ "$(uname -s)" = Linux ] || storage=volumes
		quietly "$M_PREPARING" "${DOCKER[@]}" run --rm --entrypoint node --user "$RUN_UID:$RUN_GID" \
			--volume "$FOLDER:/out" "$image" \
			scripts/install-stack.js generate --media "$MEDIA" --client "$client" --server "$server" \
			--timezone "$(time_zone)" --busy "$(busy_ports)" --puid "$RUN_UID" --pgid "$RUN_GID" \
			--storage "$storage" --image "$image" || stop "$M_STEP_FAILED"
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
	if [ "$is_new" = 1 ] && [ "$server" = plex ] && [ "${CINEPHAGE_YES:-}" != 1 ]; then
		echo
		wrapped "$M_PLEX_CLAIM"
		ask "$M_PLEX_ASK"
		claim="$REPLY"
	fi
	# sudo hands no variable over by itself.
	if [ "${DOCKER[0]}" = sudo ]; then
		COMPOSE=(sudo env "PLEX_CLAIM=$claim" "${COMPOSE[@]:1}")
	else
		export PLEX_CLAIM="$claim"
	fi
	quietly "$M_STARTING" "${COMPOSE[@]}" up --detach --remove-orphans || stop "$M_STEP_FAILED"

	local port address network
	port="$(setting CINEPHAGE_PORT)"
	address="http://localhost:$port"
	quietly "$M_WAITING" wait_until_ready "$address" || stop "$M_NOT_READY" "$address"

	local links=("$M_DONE_OPEN" "$LINK$address$RESET")
	network="$(network_address)"
	[ -z "$network" ] || links+=("$M_DONE_NETWORK" "http://$network:$port")
	links+=("$M_SUMMARY_INSTALL" "$FOLDER")
	printf '\n  %s┌  √ %s%s\n  %s│%s\n' "$GOOD" "$M_DONE" "$RESET" "$GOOD" "$RESET"
	rows "$GOOD" "${links[@]}"

	# Plex and Emby create their own account; the others got this one.
	local id programs=""
	for id in qbittorrent transmission deluge sabnzbd nzbget jellyfin; do
		! grep -q "^  $id:" "$FOLDER/docker-compose.yaml" || programs="$programs${programs:+, }$(name_of "$id")"
	done
	if [ -n "$programs" ]; then
		printf '  %s│\n  │%s  %s%s%s\n' "$GOOD" "$RESET" "$STRONG" "$(say "$M_DONE_LOGIN" "$programs")" "$RESET"
		rows "$GOOD" \
			"$M_DONE_USER" "$(setting STACK_USERNAME)" \
			"$M_DONE_PASSWORD" "$(setting STACK_PASSWORD)"
		printf '  %s│%s  %s%s%s\n' "$GOOD" "$RESET" "$SOFT" "$(say "$M_DONE_SAVED" "$FOLDER/.env")" "$RESET"
	fi
	printf '  %s└%s\n\n  %s%s%s\n\n' "$GOOD" "$RESET" "$SOFT" "$M_DONE_UPDATE" "$RESET"
}

# Last line, so that a download cut in the middle runs nothing.
main "$@"
