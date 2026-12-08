import { useEffect, useRef, useState } from 'react';
import Alert from 'react-bootstrap/Alert';
import Badge from 'react-bootstrap/Badge';
import Button from 'react-bootstrap/Button';
import Card from 'react-bootstrap/Card';
import Col from 'react-bootstrap/Col';
import Form from 'react-bootstrap/Form';
import Row from 'react-bootstrap/Row';
import Spinner from 'react-bootstrap/Spinner';
import Tab from 'react-bootstrap/Tab';
import Table from 'react-bootstrap/Table';
import Tabs from 'react-bootstrap/Tabs';
import { API, useApi } from '../useApi';

const API_URL = `${API}/kafka`;
const POLL_MS = 5000;

const TOPICO_INICIAL = { name: '', partitions: 3, replicationFactor: 3, cleanupPolicy: 'delete', retentionMs: '' };
const CARGA_INICIAL = { topic: 'reservations.events', records: 50000, recordSize: 100 };
const RESET_INICIAL = { topic: '', to: 'EARLIEST', datetime: '' };

// Ayuda corta para cada configuración editable (misma lista blanca que el back)
const AYUDA_CONFIG = {
  'cleanup.policy': 'delete = borra por tiempo/tamaño · compact = deja el último valor por clave',
  'retention.ms': 'Cuánto se guardan los mensajes (ms). -1 = sin límite',
  'retention.bytes': 'Tamaño máximo por partición antes de borrar. -1 = sin límite',
  'segment.ms': 'Cada cuánto se cierra un segmento (la retención/compactación actúa sobre segmentos cerrados)',
  'min.insync.replicas': 'Réplicas que deben confirmar con acks=all',
  'max.message.bytes': 'Tamaño máximo de un lote de mensajes',
  'compression.type': 'producer = respeta la compresión del productor',
};

const DIA_MS = 86400000;
const formatMs = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return v === '-1' ? 'sin límite' : null;
  if (n % DIA_MS === 0) return `${n / DIA_MS} d`;
  if (n % 3600000 === 0) return `${n / 3600000} h`;
  return null;
};

const describirError = (err) => {
  const campos = err?.data?.errors;
  if (campos && Object.keys(campos).length > 0) {
    return `${err.message}: ${Object.entries(campos)
      .map(([campo, msg]) => `${campo} → ${msg}`)
      .join(' · ')}`;
  }
  return err?.message ?? 'Error desconocido';
};

function MetricCard({ titulo, valor, variante, detalle }) {
  return (
    <div className="as-stat h-100" style={variante ? { background: '#f5d9cc', color: '#7c3418' } : undefined}>
      <p className="m-0">{titulo}</p>
      <p className="as-stat-value" style={{ color: 'inherit' }}>{valor ?? '—'}</p>
      {detalle && <p className="m-0 mt-2 small">{detalle}</p>}
    </div>
  );
}

function Candado({ protegido }) {
  if (!protegido) return null;
  return <span title="Tópico del sistema: no se puede eliminar ni reparticionar" className="me-1">🔒</span>;
}

// Barras horizontales (mismo layout que "reservas por estado" del dashboard)
function Barras({ items, color, vacio }) {
  const max = Math.max(1, ...items.map((i) => i.valor));
  if (items.length === 0) return <p className="small text-muted m-0">{vacio}</p>;
  return (
    <ul className="list-unstyled m-0 d-flex flex-column gap-2">
      {items.map((i) => (
        <li key={i.key} className="as-barra-estado" title={i.detalle}>
          <span className="small fw-semibold text-truncate">{i.label}</span>
          <span className="as-meter-track" style={{ height: 18, borderRadius: 6 }} aria-hidden="true">
            <span className="as-meter-fill" style={{ borderRadius: 6, width: `${(i.valor / max) * 100}%`, background: color }} />
          </span>
          <span className="text-end fw-semibold">{i.valor.toLocaleString('es-CL')}</span>
        </li>
      ))}
    </ul>
  );
}

// Lag sumado por consumidor; las particiones sin dueño (grupo detenido) van a "Sin asignar"
const lagPorConsumidor = (grupo) => {
  const duenio = {};
  grupo.members.forEach((m, i) => m.assignments.forEach((a) => { duenio[a] = i; }));
  const filas = grupo.members.map((m, i) => ({ key: `m${i}`, label: m.clientId, valor: 0, particiones: m.assignments.length }));
  const sinAsignar = { key: 'sin', label: 'Sin asignar', valor: 0, particiones: 0 };
  grupo.offsets.forEach((o) => {
    const fila = filas[duenio[`${o.topic}-${o.partition}`]] ?? sinAsignar;
    fila.valor += o.lag;
    if (fila === sinAsignar) sinAsignar.particiones += 1;
  });
  return [...filas, ...(sinAsignar.particiones > 0 ? [sinAsignar] : [])].map((f) => ({
    ...f,
    detalle: `${f.particiones} partición(es) · lag ${f.valor}`,
  }));
};

const colorEstado = (s) => (s === 'STABLE' ? 'success' : s === 'EMPTY' ? 'secondary' : 'warning');

// Página de administración de Kafka (solo Admin): tópicos, configuración y
// consumer groups vía ms-andesstay-kafka-admin.
export default function KafkaAdmin() {
  const { fetchWithToken } = useApi();

  const [cluster, setCluster] = useState(null);
  const [topics, setTopics] = useState([]);
  const [groups, setGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [lastUpdate, setLastUpdate] = useState(null);
  const [loadError, setLoadError] = useState('');

  const [mensaje, setMensaje] = useState(null);
  const [enviando, setEnviando] = useState(false);

  const [tab, setTab] = useState('topicos');
  const [topico, setTopico] = useState(TOPICO_INICIAL);
  const [detalleTopico, setDetalleTopico] = useState(null);
  const [configs, setConfigs] = useState({});
  const [particiones, setParticiones] = useState('');
  const [detalleGrupo, setDetalleGrupo] = useState(null);
  const [reset, setReset] = useState(RESET_INICIAL);
  const [carga, setCarga] = useState(CARGA_INICIAL);
  const [estadoCarga, setEstadoCarga] = useState(null);

  const cargarRef = useRef(() => {});
  const abiertoRef = useRef({ topic: null, group: null });
  useEffect(() => {
    abiertoRef.current = { topic: detalleTopico?.name ?? null, group: detalleGrupo?.groupId ?? null };
  }, [detalleTopico?.name, detalleGrupo?.groupId]);

  useEffect(() => {
    let activo = true;
    const cargar = async () => {
      const { topic, group } = abiertoRef.current;
      const [cl, ts, gs, td, gd, lt] = await Promise.allSettled([
        fetchWithToken(`${API_URL}/cluster`),
        fetchWithToken(`${API_URL}/topics`),
        fetchWithToken(`${API_URL}/groups`),
        topic && fetchWithToken(`${API_URL}/topics/${encodeURIComponent(topic)}`),
        group && fetchWithToken(`${API_URL}/groups/${encodeURIComponent(group)}`),
        fetchWithToken(`${API_URL}/load-test`),
      ]);
      if (lt.status === 'fulfilled') setEstadoCarga(lt.value);
      if (!activo) return;
      // Solo si sigue abierto el mismo; si falla (ej. lo eliminaron) se deja como estaba
      if (td.value) setDetalleTopico((d) => (d?.name === td.value.name ? td.value : d));
      if (gd.value) setDetalleGrupo((d) => (d?.groupId === gd.value.groupId ? gd.value : d));
      if (cl.status === 'fulfilled') setCluster(cl.value);
      if (ts.status === 'fulfilled') setTopics(Array.isArray(ts.value) ? ts.value : []);
      if (gs.status === 'fulfilled') setGroups(Array.isArray(gs.value) ? gs.value : []);
      const fallo = [cl, ts, gs].find((r) => r.status === 'rejected');
      setLoadError(fallo ? describirError(fallo.reason) : '');
      setLastUpdate(new Date());
      setLoading(false);
    };
    cargarRef.current = cargar;
    cargar();
    const intervalo = setInterval(cargar, POLL_MS);
    return () => {
      activo = false;
      clearInterval(intervalo);
    };
  }, []);

  const ejecutar = async (operacion, textoOk, alTerminar) => {
    setEnviando(true);
    setMensaje(null);
    try {
      const res = await operacion();
      setMensaje({ variant: 'success', text: textoOk });
      alTerminar?.(res);
      await cargarRef.current();
    } catch (err) {
      console.error('Error en operación de Kafka:', err);
      setMensaje({ variant: 'danger', text: describirError(err) });
    } finally {
      setEnviando(false);
    }
  };

  const enviarJson = (url, method, body) => fetchWithToken(url, { method, body: JSON.stringify(body) });
  const url = (...partes) => `${API_URL}/${partes.map(encodeURIComponent).join('/')}`;

  const mostrarTopico = (t) => {
    setDetalleTopico(t);
    setConfigs(Object.fromEntries(t.configs.map((c) => [c.name, c.value ?? ''])));
    setParticiones(String(t.partitions.length));
  };

  const abrirTopico = (name) =>
    fetchWithToken(url('topics', name))
      .then(mostrarTopico)
      .catch((err) => setMensaje({ variant: 'danger', text: describirError(err) }));

  const abrirGrupo = (groupId) =>
    fetchWithToken(url('groups', groupId))
      .then((g) => {
        setDetalleGrupo(g);
        setReset({ ...RESET_INICIAL, topic: g.offsets[0]?.topic ?? '' });
      })
      .catch((err) => setMensaje({ variant: 'danger', text: describirError(err) }));

  const crearTopico = (e) => {
    e.preventDefault();
    const configs = { 'cleanup.policy': topico.cleanupPolicy };
    if (topico.retentionMs !== '') configs['retention.ms'] = topico.retentionMs;
    const name = topico.name.trim();
    ejecutar(
      () =>
        enviarJson(`${API_URL}/topics`, 'POST', {
          name,
          partitions: Number(topico.partitions),
          replicationFactor: Number(topico.replicationFactor),
          configs,
        }),
      `Tópico '${name}' creado.`,
      (t) => {
        setTopico(TOPICO_INICIAL);
        mostrarTopico(t);
      }
    );
  };

  const guardarConfigs = (e) => {
    e.preventDefault();
    // Solo se envía lo que cambió; un valor vacío vuelve al default del broker
    const original = Object.fromEntries(detalleTopico.configs.map((c) => [c.name, c.value ?? '']));
    const cambios = Object.fromEntries(Object.entries(configs).filter(([k, v]) => v !== original[k]));
    if (Object.keys(cambios).length === 0) {
      setMensaje({ variant: 'info', text: 'No hay cambios en la configuración.' });
      return;
    }
    ejecutar(
      () => enviarJson(url('topics', detalleTopico.name, 'configs'), 'PUT', { configs: cambios }),
      `Configuración de '${detalleTopico.name}' actualizada: ${Object.keys(cambios).join(', ')}.`,
      mostrarTopico
    );
  };

  const aumentarParticiones = (e) => {
    e.preventDefault();
    ejecutar(
      () =>
        enviarJson(url('topics', detalleTopico.name, 'partitions'), 'POST', {
          totalPartitions: Number(particiones),
        }),
      `'${detalleTopico.name}' ahora tiene ${particiones} particiones.`,
      mostrarTopico
    );
  };

  const eliminarTopico = (name) => {
    if (!window.confirm(`¿Eliminar el tópico '${name}'? Se pierden todos sus mensajes.`)) return;
    ejecutar(
      () => fetchWithToken(url('topics', name), { method: 'DELETE' }),
      `Tópico '${name}' eliminado.`,
      () => setDetalleTopico((d) => (d?.name === name ? null : d))
    );
  };

  const generarCarga = (e) => {
    e.preventDefault();
    const { topic, records, recordSize } = carga;
    ejecutar(
      () =>
        enviarJson(url('topics', topic, 'load-test'), 'POST', {
          records: Number(records),
          recordSize: Number(recordSize),
        }),
      `Prueba de carga iniciada: ${Number(records).toLocaleString('es-CL')} mensajes en '${topic}'.`,
      setEstadoCarga
    );
  };

  const resetearOffsets = (e) => {
    e.preventDefault();
    const { groupId } = detalleGrupo;
    const destino = reset.to === 'DATETIME' ? new Date(reset.datetime).toLocaleString('es-CL') : reset.to.toLowerCase();
    if (!window.confirm(`¿Mover los offsets de '${groupId}' en '${reset.topic}' a ${destino}? El grupo reprocesará o saltará mensajes.`)) return;
    ejecutar(
      () =>
        enviarJson(url('groups', groupId, 'reset-offsets'), 'POST', {
          topic: reset.topic,
          to: reset.to,
          datetime: reset.to === 'DATETIME' && reset.datetime ? new Date(reset.datetime).toISOString() : null,
        }),
      `Offsets de '${groupId}' en '${reset.topic}' movidos a ${destino}. Al reiniciar el micro consumirá desde ahí.`,
      () => abrirGrupo(groupId)
    );
  };

  if (loading) {
    return (
      <div className="text-center my-5">
        <Spinner animation="border" variant="primary" />
        <p className="mt-2 text-muted">Cargando el estado de Kafka...</p>
      </div>
    );
  }

  const lagTotal = groups.reduce((s, g) => s + g.totalLag, 0);
  const visibles = topics.filter((t) => !t.internal);

  return (
    <main className="as-page">
      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 pb-3 mb-4 border-bottom">
        <div>
          <h1 className="as-page-title">Kafka</h1>
          <small className="text-muted">
            Se actualiza cada {POLL_MS / 1000} s
            {lastUpdate && ` · última actualización ${lastUpdate.toLocaleTimeString('es-CL')}`}
          </small>
        </div>

        {/*boton de la ui de kafka */}
        <div className="d-flex flex-wrap gap-2">
          <Button variant="outline-secondary" onClick={() => cargarRef.current()}>
            Actualizar
          </Button>
          {cluster?.managementUrl && (
            <Button
              className="btn btn-primary"
              href={cluster.managementUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="Abre la interfaz web de Kafka"
            >
              Abrir Kafka UI ↗
            </Button>
          )}
        </div>
      </div>

      {loadError && <Alert variant="warning">No se pudo cargar toda la información: {loadError}</Alert>}
      {mensaje && (
        <Alert variant={mensaje.variant} dismissible onClose={() => setMensaje(null)}>
          {mensaje.text}
        </Alert>
      )}

      {cluster?.brokers?.length > 0 && (
        <div className="mb-3 d-flex flex-wrap align-items-center gap-2">
          <span className="fw-semibold">Clúster ({cluster.brokers.length} brokers):</span>
          {cluster.brokers.map((b) => (
            <Badge key={b.id} bg={b.controller ? 'primary' : 'success'} className="p-2" title={b.controller ? 'Controlador' : undefined}>
              ● {b.id} · {b.host}:{b.port}{b.controller ? ' (controlador)' : ''}
            </Badge>
          ))}
        </div>
      )}

      <Row className="g-3 mb-4">
        <Col xs={6} lg={3}>
          <MetricCard titulo="Brokers" valor={cluster?.brokers?.length} detalle="Nodos del clúster" />
        </Col>
        <Col xs={6} lg={3}>
          <MetricCard titulo="Tópicos" valor={visibles.length} detalle="Sin contar los internos" />
        </Col>
        <Col xs={6} lg={3}>
          <MetricCard titulo="Consumer groups" valor={groups.length} detalle="Grupos registrados" />
        </Col>
        <Col xs={6} lg={3}>
          <MetricCard
            titulo="Lag total"
            valor={lagTotal}
            variante={lagTotal > 0 ? 'danger' : undefined}
            detalle={lagTotal > 0 ? 'Mensajes sin consumir' : 'Todo consumido'}
          />
        </Col>
      </Row>

      {cluster?.brokers?.length > 0 && (
        <Card className="shadow-sm border-0 mb-4">
          <Card.Body>
            <Card.Title className="h6">Distribución de carga entre brokers</Card.Title>
            <Row className="g-4">
              <Col md={4}>
                <p className="small text-muted mb-2">
                  Mensajes escritos en las particiones que lidera cada broker: es la carga de escritura real.
                </p>
                <Barras
                  color="var(--as-clay)"
                  items={cluster.brokers.map((b) => ({
                    key: b.id, label: `Broker ${b.id}`, valor: b.messages, detalle: `${b.host}:${b.port}`,
                  }))}
                />
              </Col>
              <Col md={4}>
                <p className="small text-muted mb-2">
                  Particiones líder: el líder atiende todas las lecturas y escrituras de su partición.
                </p>
                <Barras
                  color="var(--as-ink)"
                  items={cluster.brokers.map((b) => ({
                    key: b.id, label: `Broker ${b.id}`, valor: b.leaders, detalle: `${b.host}:${b.port}`,
                  }))}
                />
              </Col>
              <Col md={4}>
                <p className="small text-muted mb-2">
                  Réplicas guardadas: copias (líder + seguidoras) que almacena cada broker.
                </p>
                <Barras
                  color="var(--as-forest)"
                  items={cluster.brokers.map((b) => ({
                    key: b.id, label: `Broker ${b.id}`, valor: b.replicas, detalle: `${b.host}:${b.port}`,
                  }))}
                />
              </Col>
            </Row>
            <Form.Text muted>
              Barras parejas = carga balanceada. Los mensajes cuentan todo lo escrito desde que existe cada tópico.
              Si un broker cae, sus particiones líder (y sus mensajes) pasan a otro y su barra baja a 0.
            </Form.Text>
          </Card.Body>
        </Card>
      )}

      <Card className="shadow-sm border-0 mb-4">
        <Card.Body>
          <Card.Title className="h6">Prueba de carga</Card.Title>
          <p className="small text-muted">
            Igual que <code>kafka-producer-perf-test</code>: publica mensajes de prueba sin clave, que Kafka reparte
            entre las particiones. Mira cómo crecen las barras de mensajes y el lag de los consumer groups.
          </p>
          <Form onSubmit={generarCarga}>
            <Row className="g-2 align-items-end">
              <Col md={4}>
                <Form.Label className="small mb-1">Tópico</Form.Label>
                <Form.Select value={carga.topic} onChange={(e) => setCarga({ ...carga, topic: e.target.value })}>
                  {visibles.map((t) => (
                    <option key={t.name} value={t.name}>{t.name}</option>
                  ))}
                </Form.Select>
              </Col>
              <Col xs={6} md={3}>
                <Form.Label className="small mb-1">Mensajes (máx. 100.000)</Form.Label>
                <Form.Control
                  type="number" min={1} max={100000}
                  value={carga.records}
                  onChange={(e) => setCarga({ ...carga, records: e.target.value })}
                />
              </Col>
              <Col xs={6} md={2}>
                <Form.Label className="small mb-1">Tamaño (bytes)</Form.Label>
                <Form.Control
                  type="number" min={1} max={10240}
                  value={carga.recordSize}
                  onChange={(e) => setCarga({ ...carga, recordSize: e.target.value })}
                />
              </Col>
              <Col xs="auto" className="ms-auto">
                <Button type="submit" disabled={enviando || estadoCarga?.running || !carga.topic}>
                  {estadoCarga?.running ? 'Enviando...' : 'Generar carga'}
                </Button>
              </Col>
            </Row>
            {visibles.find((t) => t.name === carga.topic)?.protectedTopic && (
              <Form.Text className="d-block mt-2" style={{ color: 'var(--as-clay-ink)' }}>
                Es un tópico del sistema: sus consumidores no pueden leer estos mensajes de prueba y los mandan a su DLT
                (sirve para mostrar el manejo de errores, pero deja registros ahí).
              </Form.Text>
            )}
          </Form>

          {estadoCarga?.topic && (() => {
            const { running, topic, total, sent, failed, startedAt, finishedAt, error } = estadoCarga;
            const segundos = Math.max(0.001, ((finishedAt ? new Date(finishedAt) : new Date()) - new Date(startedAt)) / 1000);
            return (
              <div className="mt-3 d-flex flex-column gap-2">
                <div className="small d-flex flex-wrap justify-content-between gap-2">
                  <span>
                    <strong>{running ? 'En curso' : 'Última prueba'}</strong> en <code>{topic}</code>:{' '}
                    {sent.toLocaleString('es-CL')} / {total.toLocaleString('es-CL')} enviados
                    {failed > 0 && `, ${failed.toLocaleString('es-CL')} fallidos`}
                  </span>
                  <span className="text-muted">
                    {Math.round(sent / segundos).toLocaleString('es-CL')} msg/s · {segundos.toFixed(1)} s
                  </span>
                </div>
                <span className="as-meter-track" style={{ height: 10 }} aria-hidden="true">
                  <span
                    className="as-meter-fill"
                    style={{ width: `${(sent / Math.max(1, total)) * 100}%`, background: error ? '#ef4444' : 'var(--as-forest)' }}
                  />
                </span>
                {error && <Alert variant="danger" className="small py-2 m-0">Se detuvo por un error: {error}</Alert>}
              </div>
            );
          })()}
        </Card.Body>
      </Card>

      <Tabs activeKey={tab} onSelect={(k) => setTab(k)} className="mb-3">
        {/* ---------------- Tópicos ---------------- */}
        <Tab eventKey="topicos" title={`Tópicos (${visibles.length})`}>
          <Card className="shadow-sm border-0 mb-3">
            <Card.Body>
              <Card.Title className="h6">Crear tópico</Card.Title>
              <Form onSubmit={crearTopico}>
                <Row className="g-2 align-items-end">
                  <Col md={4}>
                    <Form.Label className="small mb-1">Nombre</Form.Label>
                    <Form.Control
                      placeholder="demo.eventos"
                      value={topico.name}
                      onChange={(e) => setTopico({ ...topico, name: e.target.value })}
                    />
                  </Col>
                  <Col xs={6} md={2}>
                    <Form.Label className="small mb-1">Particiones</Form.Label>
                    <Form.Control
                      type="number" min={1} max={50}
                      value={topico.partitions}
                      onChange={(e) => setTopico({ ...topico, partitions: e.target.value })}
                    />
                  </Col>
                  <Col xs={6} md={2}>
                    <Form.Label className="small mb-1">Réplicas</Form.Label>
                    <Form.Control
                      type="number" min={1} max={3}
                      value={topico.replicationFactor}
                      onChange={(e) => setTopico({ ...topico, replicationFactor: e.target.value })}
                    />
                  </Col>
                  <Col xs={6} md={2}>
                    <Form.Label className="small mb-1">Cleanup</Form.Label>
                    <Form.Select
                      value={topico.cleanupPolicy}
                      onChange={(e) => setTopico({ ...topico, cleanupPolicy: e.target.value })}
                    >
                      <option value="delete">delete</option>
                      <option value="compact">compact</option>
                    </Form.Select>
                  </Col>
                  <Col xs={6} md={2}>
                    <Form.Label className="small mb-1">Retención (ms)</Form.Label>
                    <Form.Control
                      type="number"
                      placeholder="604800000"
                      value={topico.retentionMs}
                      onChange={(e) => setTopico({ ...topico, retentionMs: e.target.value })}
                    />
                  </Col>
                  <Col xs="auto" className="ms-auto">
                    <Button type="submit" disabled={enviando}>
                      {enviando ? 'Creando...' : 'Crear tópico'}
                    </Button>
                  </Col>
                </Row>
              </Form>
            </Card.Body>
          </Card>

          <Table responsive hover className="align-middle as-table-wrap">
            <thead className="table-light">
              <tr>
                <th>Tópico</th>
                <th className="text-end">Particiones</th>
                <th className="text-end">Réplicas</th>
                <th className="text-center">Acción</th>
              </tr>
            </thead>
            <tbody>
              {visibles.length === 0 ? (
                <tr>
                  <td colSpan="4" className="text-center text-muted py-3">No hay tópicos.</td>
                </tr>
              ) : (
                visibles.map((t) => (
                  <tr key={t.name} className={detalleTopico?.name === t.name ? 'table-active' : undefined}>
                    <td className="text-nowrap">
                      <Candado protegido={t.protectedTopic} />
                      <code>{t.name}</code>
                      {t.name.endsWith('.DLT') && <Badge bg="secondary" className="ms-2">DLT</Badge>}
                    </td>
                    <td className="text-end">{t.partitions}</td>
                    <td className="text-end">{t.replicationFactor}</td>
                    <td className="text-center text-nowrap">
                      <Button size="sm" variant="outline-primary" className="me-2" onClick={() => abrirTopico(t.name)}>
                        Ver / editar
                      </Button>
                      {t.protectedTopic ? (
                        <span className="small text-muted">Protegido</span>
                      ) : (
                        <Button size="sm" variant="outline-danger" disabled={enviando} onClick={() => eliminarTopico(t.name)}>
                          Eliminar
                        </Button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </Table>

          {detalleTopico && (
            <Card className="shadow-sm border-0 mb-3">
              <Card.Body>
                <div className="d-flex justify-content-between align-items-start mb-3">
                  <Card.Title className="h6 m-0">
                    <Candado protegido={detalleTopico.protectedTopic} />
                    <code>{detalleTopico.name}</code>
                  </Card.Title>
                  <Button size="sm" variant="link" onClick={() => setDetalleTopico(null)}>Cerrar</Button>
                </div>

                <Row className="g-4">
                  <Col lg={6}>
                    <h2 className="h6">Configuración</h2>
                    <Form onSubmit={guardarConfigs}>
                      {detalleTopico.configs.map((c) => (
                        <Form.Group key={c.name} className="mb-2">
                          <Form.Label className="small mb-1 d-flex justify-content-between">
                            <code>{c.name}</code>
                            <span className="text-muted">
                              {c.isDefault ? 'default del broker' : 'override del tópico'}
                              {formatMs(configs[c.name]) && c.name.endsWith('.ms') && ` · ${formatMs(configs[c.name])}`}
                            </span>
                          </Form.Label>
                          {c.name === 'cleanup.policy' ? (
                            <Form.Select
                              value={configs[c.name] ?? ''}
                              onChange={(e) => setConfigs({ ...configs, [c.name]: e.target.value })}
                            >
                              <option value="delete">delete</option>
                              <option value="compact">compact</option>
                              <option value="compact,delete">compact,delete</option>
                            </Form.Select>
                          ) : (
                            <Form.Control
                              size="sm"
                              value={configs[c.name] ?? ''}
                              onChange={(e) => setConfigs({ ...configs, [c.name]: e.target.value })}
                            />
                          )}
                          <Form.Text muted>{AYUDA_CONFIG[c.name]}</Form.Text>
                        </Form.Group>
                      ))}
                      <Button type="submit" size="sm" disabled={enviando}>Guardar configuración</Button>
                      {detalleTopico.protectedTopic && (
                        <Form.Text muted className="d-block mt-2">
                          Tópico del sistema: al reiniciar su micro dueño, la configuración vuelve a la definida en el código.
                        </Form.Text>
                      )}
                    </Form>
                  </Col>

                  <Col lg={6}>
                    <h2 className="h6">Particiones ({detalleTopico.partitions.length})</h2>
                    <p className="small text-muted mb-2">Mensajes escritos en cada partición:</p>
                    <div className="mb-3">
                      <Barras
                        color="var(--as-clay)"
                        items={detalleTopico.partitions.map((p) => ({
                          key: p.partition,
                          label: `Partición ${p.partition} → broker ${p.leader ?? '—'}`,
                          valor: p.messages ?? 0,
                        }))}
                      />
                    </div>
                    <Table size="sm" responsive className="align-middle">
                      <thead className="table-light">
                        <tr>
                          <th>#</th>
                          <th>Líder</th>
                          <th>Réplicas</th>
                          <th>ISR</th>
                          <th className="text-end">Mensajes</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detalleTopico.partitions.map((p) => {
                          const subReplicada = p.isr.length < p.replicas.length;
                          return (
                            <tr key={p.partition} className={subReplicada ? 'table-warning' : undefined}>
                              <td>{p.partition}</td>
                              <td>{p.leader ?? <Badge bg="danger">sin líder</Badge>}</td>
                              <td>{p.replicas.join(', ')}</td>
                              <td title={subReplicada ? 'Hay réplicas fuera de sincronía' : undefined}>{p.isr.join(', ')}</td>
                              <td className="text-end">{p.messages?.toLocaleString('es-CL') ?? '—'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </Table>
                    {!detalleTopico.protectedTopic && (
                      <Form onSubmit={aumentarParticiones} className="d-flex gap-2 align-items-end">
                        <div>
                          <Form.Label className="small mb-1">Total de particiones</Form.Label>
                          <Form.Control
                            size="sm" type="number"
                            min={detalleTopico.partitions.length + 1} max={50}
                            value={particiones}
                            onChange={(e) => setParticiones(e.target.value)}
                          />
                        </div>
                        <Button type="submit" size="sm" variant="outline-primary" disabled={enviando}>Aumentar</Button>
                      </Form>
                    )}
                    <Form.Text muted>
                      Kafka solo permite aumentar particiones; al hacerlo cambia a qué partición va cada clave.
                    </Form.Text>
                  </Col>
                </Row>
              </Card.Body>
            </Card>
          )}
        </Tab>

        {/* ---------------- Consumer groups ---------------- */}
        <Tab eventKey="grupos" title={`Consumer groups (${groups.length})`}>
          <Table responsive hover className="align-middle as-table-wrap">
            <thead className="table-light">
              <tr>
                <th>Grupo</th>
                <th>Estado</th>
                <th className="text-end">Miembros</th>
                <th className="text-end">Lag</th>
                <th className="text-center">Acción</th>
              </tr>
            </thead>
            <tbody>
              {groups.length === 0 ? (
                <tr>
                  <td colSpan="5" className="text-center text-muted py-3">No hay consumer groups.</td>
                </tr>
              ) : (
                groups.map((g) => (
                  <tr key={g.groupId} className={detalleGrupo?.groupId === g.groupId ? 'table-active' : undefined}>
                    <td><code>{g.groupId}</code></td>
                    <td><Badge bg={colorEstado(g.state)}>{g.state}</Badge></td>
                    <td className="text-end">{g.members}</td>
                    <td className="text-end">
                      {g.totalLag > 0 ? <Badge bg="warning" text="dark">{g.totalLag}</Badge> : 0}
                    </td>
                    <td className="text-center">
                      <Button size="sm" variant="outline-primary" onClick={() => abrirGrupo(g.groupId)}>
                        Ver detalle
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </Table>

          {detalleGrupo && (
            <Card className="shadow-sm border-0 mb-3">
              <Card.Body>
                <div className="d-flex justify-content-between align-items-start mb-3">
                  <Card.Title className="h6 m-0">
                    <code>{detalleGrupo.groupId}</code>{' '}
                    <Badge bg={colorEstado(detalleGrupo.state)}>{detalleGrupo.state}</Badge>
                  </Card.Title>
                  <Button size="sm" variant="link" onClick={() => setDetalleGrupo(null)}>Cerrar</Button>
                </div>

                <h2 className="h6">Miembros ({detalleGrupo.members.length})</h2>
                {detalleGrupo.members.length === 0 ? (
                  <p className="small text-muted">Sin consumidores conectados.</p>
                ) : (
                  <ul className="small">
                    {detalleGrupo.members.map((m, i) => (
                      <li key={`${m.clientId}-${i}`}>
                        <code>{m.clientId}</code> ({m.host}): {m.assignments.join(', ') || 'sin particiones'}
                      </li>
                    ))}
                  </ul>
                )}

                <h2 className="h6">Lag por consumidor</h2>
                <p className="small text-muted mb-2">
                  Cada consumidor del grupo recibe un conjunto de particiones; el lag es lo que le falta por procesar.
                </p>
                <div className="mb-3">
                  <Barras color="var(--as-clay)" items={lagPorConsumidor(detalleGrupo)} vacio="El grupo no tiene particiones asignadas." />
                </div>

                <h2 className="h6">Offsets y lag por partición</h2>
                <Table size="sm" responsive className="align-middle">
                  <thead className="table-light">
                    <tr>
                      <th>Tópico</th>
                      <th>Partición</th>
                      <th className="text-end">Confirmado</th>
                      <th className="text-end">Fin del log</th>
                      <th className="text-end">Lag</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detalleGrupo.offsets.map((o) => (
                      <tr key={`${o.topic}-${o.partition}`} className={o.lag > 0 ? 'table-warning' : undefined}>
                        <td><code>{o.topic}</code></td>
                        <td>{o.partition}</td>
                        <td className="text-end">{o.committed ?? '—'}</td>
                        <td className="text-end">{o.logEnd}</td>
                        <td className="text-end">{o.lag}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>

                <h2 className="h6 mt-3">Resetear offsets (replay)</h2>
                {detalleGrupo.members.length > 0 && (
                  <Alert variant="info" className="small py-2">
                    El grupo tiene consumidores conectados: detén el micro antes de resetear (Kafka lo rechaza si no).
                  </Alert>
                )}
                <Form onSubmit={resetearOffsets}>
                  <Row className="g-2 align-items-end">
                    <Col md={4}>
                      <Form.Label className="small mb-1">Tópico</Form.Label>
                      <Form.Select value={reset.topic} onChange={(e) => setReset({ ...reset, topic: e.target.value })}>
                        <option value="">Selecciona un tópico</option>
                        {[...new Set([...detalleGrupo.offsets.map((o) => o.topic), ...visibles.map((t) => t.name)])].map((n) => (
                          <option key={n} value={n}>{n}</option>
                        ))}
                      </Form.Select>
                    </Col>
                    <Col md={3}>
                      <Form.Label className="small mb-1">Mover a</Form.Label>
                      <Form.Select value={reset.to} onChange={(e) => setReset({ ...reset, to: e.target.value })}>
                        <option value="EARLIEST">Inicio (reprocesa todo)</option>
                        <option value="LATEST">Final (salta lo pendiente)</option>
                        <option value="DATETIME">Una fecha</option>
                      </Form.Select>
                    </Col>
                    {reset.to === 'DATETIME' && (
                      <Col md={3}>
                        <Form.Label className="small mb-1">Desde</Form.Label>
                        <Form.Control
                          type="datetime-local"
                          value={reset.datetime}
                          onChange={(e) => setReset({ ...reset, datetime: e.target.value })}
                        />
                      </Col>
                    )}
                    <Col xs="auto" className="ms-auto">
                      <Button
                        type="submit"
                        variant="outline-danger"
                        disabled={enviando || !reset.topic || (reset.to === 'DATETIME' && !reset.datetime)}
                      >
                        Resetear offsets
                      </Button>
                    </Col>
                  </Row>
                </Form>
              </Card.Body>
            </Card>
          )}
        </Tab>
      </Tabs>
    </main>
  );
}
