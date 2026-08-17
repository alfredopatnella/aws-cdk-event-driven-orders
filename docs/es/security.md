# Seguridad

🌐 Idioma: [English](../security.md) | **Español**

Este es un ejemplo educativo, no un sistema de producción reforzado. Este
documento es explícito sobre qué está implementado y qué no, para que no
confundas una cosa con la otra.

## Límites de confianza (trust boundaries)

```text
Internet (no confiable)
   |
   v
API Gateway  ── endpoint público HTTPS, sin autenticación
   |
   v
Order Producer Lambda ── entorno de ejecución de AWS confiable
   |
   v
OrdersEventBus (bus personalizado de EventBridge) ── confiable, con alcance de AWS IAM
   |
   +--> Inventory Lambda ── confiable
   +--> Notification Lambda ── confiable
   +--> Audit / High-value SQS queues ── confiables, con alcance de AWS IAM
```

El único cruce de límite desde una red no confiable hacia este sistema es
`POST /orders`. Todo lo que ocurre después se ejecuta bajo permisos de
servicio a servicio de AWS controlados por AWS IAM.

## Controles de seguridad implementados en este ejemplo

- **Permiso de `PutEvents` con mínimo privilegio.** Al rol de AWS IAM del
  productor se le concede `events:PutEvents` limitado específicamente al
  ARN de `OrdersEventBus` (mediante `eventBus.grantPutEventsTo(producerFn)`),
  no a todos los buses de la cuenta.
- **Roles de ejecución por función.** Cada Lambda (productor, inventario,
  notificaciones) obtiene su propio rol de ejecución generado por CDK —
  ningún rol compartido ni excesivamente amplio.
- **Los permisos de EventBridge hacia los destinos tienen alcance por
  regla/destino.** CDK genera un `AWS::Lambda::Permission` distinto por
  regla, de modo que solo el ARN de esa regla específica puede invocar
  cada Lambda, y una declaración de política de cola limitada al ARN de la
  regla específica para los destinos SQS.
- **Cifrado en tránsito.** Amazon API Gateway, AWS Lambda, Amazon
  EventBridge y Amazon SQS se acceden todos mediante TLS de forma
  predeterminada; este proyecto no desactiva eso.
- **Cifrado en reposo.** Todos los datos en reposo aquí (variables de
  entorno de Lambda, contenido de las colas SQS, logs de CloudWatch) usan
  el cifrado predeterminado administrado por AWS para cada servicio. No se
  configuran claves de AWS KMS administradas por el cliente.
- **Registro (logging) en CloudWatch.** Cada Lambda escribe logs
  estructurados (consulta "Registro estructurado" más abajo) en su propio
  grupo de logs administrado por CDK, con una política de retención de 1
  semana, de modo que los datos de log no se acumulan indefinidamente.
- **Políticas de eliminación configuradas como `DESTROY`.** Las colas y
  los grupos de logs están configurados para eliminarse junto con el
  stack, algo apropiado para un entorno de demostración desechable —
  consulta "Eliminación de recursos" en el README.

## Controles de seguridad recomendados para producción

Este ejemplo omite deliberadamente lo siguiente. No lo despliegues tal
cual para manejar datos reales de clientes.

- **Autenticación/autorización de la API.** `POST /orders` actualmente
  acepta cualquier solicitud, sin clave de API, autenticación AWS IAM,
  autorizador de Amazon Cognito ni validación JWT. Las API de producción
  deberían exigir uno de estos mecanismos (API Gateway los admite todos de
  forma nativa).
- **Abuso / limitación de solicitudes (rate limiting).** No hay ningún
  plan de uso ni throttling configurado. Los planes de uso de API Gateway
  y AWS WAF serían las adiciones naturales.
- **Validación de entrada más allá de verificaciones básicas de tipo.** El
  productor hace una validación estructural manual; los sistemas de
  producción normalmente quieren un validador de esquema (por ejemplo,
  contra `schemas/order-created-v1.json`) además de límites más estrictos
  (cantidad máxima de artículos, cantidad máxima por artículo, lista
  permitida de monedas).
- **Manejo de PII en `customerEmail`.** Este campo fluye a través del
  evento, hacia los logs de Notificaciones, y terminaría en la cola de
  auditoría y en cualquier DLQ. Los sistemas de producción deberían
  minimizar la cantidad de PII que viaja en la carga útil de un evento,
  considerar cifrado a nivel de campo o tokenización, y establecer
  políticas explícitas de retención/redacción en cada lugar donde se
  registra o encola.
- **Claves de AWS KMS administradas por el cliente.** Para cargas de
  trabajo reguladas, cifra las colas SQS y los grupos de logs con una
  clave de AWS KMS administrada por el cliente para controlar la rotación
  de claves y la política de acceso de forma independiente a los valores
  predeterminados de AWS.
- **Exposición de datos en la DLQ.** Una DLQ de destino contiene una copia
  completa de un evento cuya entrega falló — incluyendo `customerEmail`.
  Trata el acceso de lectura a la DLQ como sensible; limita el acceso de
  AWS IAM con el mismo rigor que a la ruta de datos principal, e inclúyela
  en cualquier revisión de inventario/retención de PII.
- **Consumidores idempotentes.** Debido a que EventBridge puede reentregar
  un evento en un reintento, los consumidores de producción deberían ser
  idempotentes (por ejemplo, usando como clave el `orderId` y el `id` del
  evento de EventBridge) para tolerar de forma segura la entrega al menos
  una vez (at-least-once delivery).
- **Aislamiento entre cuentas / entre entornos.** Este ejemplo despliega
  un solo bus en una sola cuenta. Las configuraciones de producción
  normalmente aíslan los buses de eventos de desarrollo/staging/producción,
  y pueden usar permisos de bus de eventos entre cuentas para
  arquitecturas multi-cuenta.
- **Observabilidad centralizada/agregada y enrutamiento de alarmas.** Las
  alarmas de este stack no tienen ninguna acción conectada (sin tópico de
  Amazon SNS, sin integración de notificación a guardia) de forma
  intencional — consulta docs/es/cost-considerations.md y el README. Una
  configuración operativa real debería enrutar estas alarmas hacia un
  sistema de guardia (on-call).

## Una nota sobre el campo `simulateFailure`

`OrderCreatedV1.simulateFailure` es un **mecanismo únicamente de
demostración** que le permite a quien llama indicarle al consumidor de
Inventario o de Notificaciones que lance una excepción, con el único fin
de que puedas observar el comportamiento de reintentos/DLQ de EventBridge
(consulta docs/es/architecture.md). Codificar instrucciones de "haz X mal"
dentro de un evento de dominio no es un patrón para llevar a producción —
un evento real solo debería describir un hecho que ocurrió, nunca llevar
instrucciones de comportamiento para un consumidor.
