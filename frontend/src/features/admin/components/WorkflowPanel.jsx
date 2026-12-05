import { Typography, Space, Select, Input, Button, Table, Switch, Alert } from "antd";
import { roleText } from "../../../i18n/labels";
const { Paragraph } = Typography;
import { useAdmin } from "../AdminContext";
export default function WorkflowPanel() {
  const {
    t,
    newStepRole,
    setNewStepRole,
    newStepLabel,
    setNewStepLabel,
    setWorkflowSteps,
    savingWorkflow,
    saveWorkflow,
    workflowSteps,
    loadWorkflow,
    loadingWorkflow,
    moveWorkflowStep,
    toggleWorkflowStep,
  } = useAdmin();
  const allStepsDisabled =
    workflowSteps.length > 0 &&
    workflowSteps.every((step) => step.enabled === false);
  return (
    <>
      <Paragraph type="secondary">
        {t(
          "Add, remove, and reorder approval steps. Each step uses an existing role. A role can be left out or used more than once. Theses already submitted keep the steps they had when they were submitted.",
        )}
      </Paragraph>
      <Space style={{ marginBottom: 12 }} wrap>
        <Select
          value={newStepRole}
          onChange={setNewStepRole}
          style={{ minWidth: 180 }}
          options={[
            { value: "reviewer", label: roleText("reviewer", t) },
            { value: "library_staff", label: roleText("library_staff", t) },
            { value: "director", label: roleText("director", t) },
          ]}
        />
        <Input
          value={newStepLabel}
          onChange={(event) => setNewStepLabel(event.target.value)}
          placeholder={t("Step label")}
          style={{ minWidth: 220 }}
        />
        <Button
          onClick={() => {
            setWorkflowSteps((current) => [
              ...current,
              { role: newStepRole, label: newStepLabel.trim(), enabled: true },
            ]);
            setNewStepLabel("");
          }}
        >
          {t("Add step")}
        </Button>
        <Button
          type="primary"
          loading={savingWorkflow}
          onClick={() => void saveWorkflow(workflowSteps)}
        >
          {t("Save workflow")}
        </Button>
        <Button onClick={() => void loadWorkflow()} loading={loadingWorkflow}>
          {t("Refresh")}
        </Button>
      </Space>
      {allStepsDisabled && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={t(
            "No review: the thesis will be archived and signed as soon as it is submitted.",
          )}
        />
      )}
      <Table
        rowKey={(row, index) => `${row.role}-${index}`}
        loading={loadingWorkflow}
        dataSource={workflowSteps}
        pagination={false}
        columns={[
          {
            title: t("Order"),
            width: 80,
            render: (_v, _row, index) => index + 1,
          },
          {
            title: t("Role"),
            dataIndex: "role",
            render: (role, row) => (
              <span style={row.enabled === false ? { opacity: 0.5 } : undefined}>
                {roleText(role, t)}
              </span>
            ),
          },
          {
            title: t("Label"),
            dataIndex: "label",
            render: (label, row) => (
              <span style={row.enabled === false ? { opacity: 0.5 } : undefined}>
                {label || "—"}
              </span>
            ),
          },
          {
            title: t("Enabled"),
            dataIndex: "enabled",
            width: 110,
            render: (enabled, _row, index) => (
              <Switch
                checked={enabled !== false}
                onChange={(checked) => toggleWorkflowStep(index, checked)}
              />
            ),
          },
          {
            title: t("Actions"),
            width: 220,
            render: (_v, _row, index) => (
              <Space>
                <Button
                  size="small"
                  disabled={index === 0}
                  onClick={() => moveWorkflowStep(index, -1)}
                >
                  {t("Up")}
                </Button>
                <Button
                  size="small"
                  disabled={index === workflowSteps.length - 1}
                  onClick={() => moveWorkflowStep(index, 1)}
                >
                  {t("Down")}
                </Button>
                <Button
                  size="small"
                  danger
                  disabled={workflowSteps.length <= 1}
                  onClick={() =>
                    setWorkflowSteps((current) =>
                      current.filter((_, itemIndex) => itemIndex !== index),
                    )
                  }
                >
                  {t("Delete")}
                </Button>
              </Space>
            ),
          },
        ]}
      />
    </>
  );
}
