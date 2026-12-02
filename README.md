# Alertas SMN para CostaSur

Cada 30 minutos, una GitHub Action baja las alertas oficiales del **Servicio Meteorológico Nacional** (CAP del Sistema de Alerta Temprana y avisos a corto plazo) y las guarda en [`smn-alerts.json`](smn-alerts.json).

La app [CostaSur](https://costasurapp.web.app) lee ese archivo para mostrar su semáforo de alertas.

Fuente de los datos: [SMN Argentina](https://www.smn.gob.ar).
