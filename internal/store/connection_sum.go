package store

import (
	"database/sql/driver"
	"errors"

	"endlessh-dashboard/internal/metricvalue"

	"modernc.org/sqlite"
)

// SQLite's integer SUM aborts the entire query on overflow, while TOTAL
// rounds large counts to float64. Return NULL for just the invalid group
// so HAVING can exclude it before ranking and limiting the results.
func init() {
	sqlite.MustRegisterFunction("endlessh_connection_sum", &sqlite.FunctionImpl{
		NArgs: 1,
		MakeAggregate: func(sqlite.FunctionContext) (sqlite.AggregateFunction, error) {
			return &connectionSum{}, nil
		},
	})
}

type connectionSum struct {
	total   int64
	invalid bool
}

func (s *connectionSum) Step(_ *sqlite.FunctionContext, args []driver.Value) error {
	if s.invalid {
		return nil
	}
	count, ok := args[0].(int64)
	if !ok {
		s.invalid = true
		return nil
	}
	total, err := metricvalue.AddInt(s.total, count)
	if err != nil {
		s.invalid = true
		return nil
	}
	s.total = total
	return nil
}

func (s *connectionSum) WindowValue(*sqlite.FunctionContext) (driver.Value, error) {
	if s.invalid {
		return nil, nil
	}
	return s.total, nil
}

// The driver requires window callbacks even for a GROUP BY aggregate.
func (*connectionSum) WindowInverse(*sqlite.FunctionContext, []driver.Value) error {
	return errors.New("endlessh_connection_sum does not support sliding windows")
}

func (*connectionSum) Final(*sqlite.FunctionContext) {}
