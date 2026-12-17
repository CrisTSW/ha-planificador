# Planificador de plans

Organitza activitats i programa accions amb els dispositius de Home Assistant. Un preset pot combinar criteris de sensors, previsió horària i accions reutilitzables. El tauler **Plans** mostra les recomanacions, els horaris i el resultat de les accions.

## Instal·lació

Requereix **Home Assistant 2026.12.2 o posterior**. Afegeix aquest repositori al **Marketplace** com a integració. Quan estigui instal·lada, obre **Configuració → Dispositius i serveis → Afegeix una integració**, cerca **Planificador de plans** i obre **Plans** al menú lateral amb un compte administrador.

Si ja tens el Planificador instal·lat, desa una còpia i actualitza la mateixa integració. Es conserven el domini `planificador_plans` i les dades que ja hi tens desades.

## Crear un pla

1. A **Presets**, configura els criteris i les dades que vols veure i afegeix les accions. Pots indicar quines s’executen a l’inici, al final o a una hora concreta, inclosa una hora de l’endemà.
2. A **Plans**, associa-hi el preset i tria la data, l’hora i la durada. Un pla pot ser puntual, setmanal o anual.
3. Activa el pla quan estigui llest. Les accions s’executen a la instància de Home Assistant amb el navegador tancat.

La previsió necessita una entitat meteorològica que proveeixi dades horàries. La revisió comprova les hores de la franja, mostra els criteris incomplerts o pendents i pot suggerir una alternativa. Les lectures dels sensors locals s’avaluen de nou a l’inici si el pla exigeix que es compleixin els criteris. Les accions es comproven aproximadament cada minut i es programen en el fus horari de la instància.

## Còpies i recuperació

- **Plans → Desa una còpia** exporta un JSON amb els plans i els presets, les hores, les repeticions i les entitats locals. Conserva aquest fitxer en privat.
- **Plans → Recupera plans → Obre una còpia** previsualitza la còpia abans d’importar-la. Manté les entrades existents i deixa els plans recuperats **pausats**. La còpia conserva la configuració editable i omet els historials d’execució.
- **Plans → Recupera plans → Recupera dades locals** cerca dades compatibles desades per edicions anteriors en aquesta mateixa instància. Els backups amb la versió de format 1 són compatibles amb aquesta versió.

## Presets compartits

A **Presets**, pots exportar i importar un preset reutilitzable amb referències anònimes. En importar-lo, assigna els aparells i sensors de casa teva abans de desar-lo. Els presets es poden compartir al [catàleg comunitari](https://github.com/CrisTSW/ha-planificador-presets).
